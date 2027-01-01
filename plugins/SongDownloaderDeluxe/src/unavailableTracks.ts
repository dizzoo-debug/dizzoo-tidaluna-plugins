import { getCredentials, TidalApi } from "@luna/lib";

import { unavailableTrackIds } from "./downloadIndex";
import { writeLibraryReport } from "./files.native";

/**
 * Tracks in the user's playlists and favorites that TIDAL greys out (not streamable in this country:
 * the label withdrew it or limits it by region), each with a streamable alternative when one exists.
 * Also the tracks the plugin found gone (TIDAL answers 404) while their cached flags still say playable.
 * The same ISRC on another release is the same recording; without one, the same title and artist with a
 * length within 2 s. Nothing is changed in TIDAL: the result is a report at the library root.
 */
export const unavailableReportName = "_tidal-unavailable-tracks";

type Track = {
	id: number | string;
	title: string;
	version?: string | null;
	duration?: number;
	isrc?: string | null;
	streamReady?: boolean;
	allowStreaming?: boolean;
	artists?: { name: string }[];
	album?: { id?: number | string; title?: string };
};
type Source = { kind: "playlist" | "favorites"; name: string; uuid?: string };
// Where a grey track sits: the playlist (by uuid, names can repeat) and its 1-based position there.
type Place = { name: string; uuid?: string; position: number };
type Alternative = { id: string; title: string; artists: string; album: string; duration?: number; match: "ISRC" | "title, artist and length"; alreadyIn?: string };
type Row = { source: string; where: Place[]; id: string; title: string; artists: string; album: string; duration?: number; isrc?: string; why: string; alternative?: Alternative; note?: string };

const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const greyedOut = (track: Track) => track.streamReady === false || track.allowStreaming === false;
// Filled per run from the plugin's own list of tracks TIDAL 404s (their flags in the cached lists can be stale).
let goneIds = new Set<string>();
// Ids greyed out in any of the user's lists this run.
let greyIds = new Set<string>();
const playable = (track: Track) => !greyedOut(track) && !goneIds.has(String(track.id));
const fullTitle = (track: Track) => (track.version ? `${track.title} (${track.version})` : track.title);
const names = (track: Track) => (track.artists ?? []).map((artist) => artist.name).join(", ");
const norm = (text: string | undefined) =>
	(text ?? "")
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "");

const get = async <T>(path: string, query = "") => {
	const response = await fetch(`https://desktop.tidal.com/v1/${path}?${query}${query ? "&" : ""}${TidalApi.queryArgs()}`, {
		headers: await TidalApi.getAuthHeaders(),
		cache: "no-store",
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) throw new Error(`TIDAL ${path.split("/")[0]} ${response.status} ${response.statusText}`);
	return (await response.json()) as T;
};

/** Every item of a paged list, 100 at a time. */
const allItems = async <T>(path: string) => {
	const items: T[] = [];
	for (let offset = 0; ; offset += 100) {
		const page = await get<{ items?: T[]; totalNumberOfItems?: number }>(path, `limit=100&offset=${offset}`);
		items.push(...(page.items ?? []));
		if ((page.items ?? []).length < 100 || items.length >= (page.totalNumberOfItems ?? 0)) return items;
		await pause(1000);
	}
};

const findAlternative = async (track: Track): Promise<Alternative | undefined> => {
	const query = `${track.artists?.[0]?.name ?? ""} ${track.title}`.trim();
	const result = await get<{ items?: Track[] }>("search/tracks", `query=${encodeURIComponent(query)}&limit=25&offset=0`);
	const candidates = (result.items ?? []).filter((candidate) => String(candidate.id) !== String(track.id) && playable(candidate) && !greyIds.has(String(candidate.id)));
	const describe = (candidate: Track, match: Alternative["match"]): Alternative => ({
		id: String(candidate.id),
		title: fullTitle(candidate),
		artists: names(candidate),
		album: candidate.album?.title ?? "",
		duration: candidate.duration,
		match,
	});
	const sameRecording = track.isrc ? candidates.find((candidate) => candidate.isrc === track.isrc) : undefined;
	if (sameRecording) return describe(sameRecording, "ISRC");
	const sameSong = candidates.find(
		(candidate) =>
			norm(fullTitle(candidate)) === norm(fullTitle(track)) &&
			norm(candidate.artists?.[0]?.name) === norm(track.artists?.[0]?.name) &&
			Math.abs((candidate.duration ?? 0) - (track.duration ?? 0)) <= 2,
	);
	return sameSong ? describe(sameSong, "title, artist and length") : undefined;
};

const csvField = (value: unknown) => {
	const text = value === undefined || value === null ? "" : String(value);
	return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export const findUnavailableTracks = async (root: string, onProgress?: (text: string) => void) => {
	const { userId } = await getCredentials();
	goneIds = new Set(unavailableTrackIds());
	const sources: { source: Source; tracks: Track[]; positions: number[] }[] = [];
	onProgress?.("Reading favorite tracks…");
	const favorites = await allItems<{ item: Track }>(`users/${userId}/favorites/tracks`);
	sources.push({ source: { kind: "favorites", name: "Favorite tracks" }, tracks: favorites.map((entry) => entry.item), positions: favorites.map((_, i) => i + 1) });
	onProgress?.("Reading playlists…");
	const playlists = await allItems<{ playlist?: { uuid: string; title: string }; uuid?: string; title?: string }>(`users/${userId}/playlists`);
	for (const [index, entry] of playlists.entries()) {
		const playlist = entry.playlist ?? (entry as { uuid: string; title: string });
		onProgress?.(`Reading playlist ${index + 1} / ${playlists.length}: ${playlist.title}`);
		await pause(1000);
		const items = await allItems<{ item: Track; type?: string }>(`playlists/${playlist.uuid}/items`);
		// Positions count videos too, as TIDAL numbers the playlist.
		const tracksOnly = items.map((it, i) => ({ it, position: i + 1 })).filter(({ it }) => it.type !== "video");
		sources.push({ source: { kind: "playlist", name: playlist.title, uuid: playlist.uuid }, tracks: tracksOnly.map(({ it }) => it.item), positions: tracksOnly.map(({ position }) => position) });
	}

	// One lookup per unavailable track, even when it sits in several playlists.
	const grey = new Map<string, { track: Track; in: string[]; places: Place[] }>();
	for (const { source, tracks, positions } of sources)
		for (const [i, track] of tracks.entries())
			if (track && !playable(track)) {
				const seen = grey.get(String(track.id)) ?? { track, in: [], places: [] };
				seen.in.push(source.name);
				seen.places.push({ name: source.name, uuid: source.uuid, position: positions[i] });
				grey.set(String(track.id), seen);
			}
	greyIds = new Set(grey.keys());

	// Streamable tracks already in the Collection or a playlist, by id and by ISRC: the same song is often there
	// twice (imported more than once, another release picked each time), one copy grey and one playable.
	const owned = new Map<string, { track: Track; in: string[] }>();
	const ownedIsrc = new Map<string, string>();
	// A track greyed out in one list can look playable in another (stale cached flags): it is never its own copy.
	for (const { source, tracks } of sources)
		for (const track of tracks)
			if (track && playable(track) && !grey.has(String(track.id))) {
				const seen = owned.get(String(track.id)) ?? { track, in: [] };
				if (!seen.in.includes(source.name)) seen.in.push(source.name);
				owned.set(String(track.id), seen);
				if (track.isrc && !ownedIsrc.has(track.isrc)) ownedIsrc.set(track.isrc, String(track.id));
			}
	const ownedCopy = (track: Track): Alternative | undefined => {
		const id = track.isrc ? ownedIsrc.get(track.isrc) : undefined;
		if (id === undefined) return undefined;
		const { track: copy, in: where } = owned.get(id)!;
		return { id, title: fullTitle(copy), artists: names(copy), album: copy.album?.title ?? "", duration: copy.duration, match: "ISRC", alreadyIn: where.join("; ") };
	};

	const rows: Row[] = [];
	let stoppedByRateLimit = false;
	for (const [index, { track, in: where, places }] of [...grey.values()].entries()) {
		onProgress?.(`Looking for alternatives ${index + 1} / ${grey.size}…`);
		const row: Row = {
			source: where.join("; "),
			where: places,
			id: String(track.id),
			title: fullTitle(track),
			artists: names(track),
			album: track.album?.title ?? "",
			duration: track.duration,
			isrc: track.isrc ?? undefined,
			why: greyedOut(track) ? "greyed out" : "TIDAL answers 404",
		};
		row.alternative = ownedCopy(track);
		if (row.alternative !== undefined) {
			rows.push(row);
			continue;
		}
		if (stoppedByRateLimit) row.note = "not looked up: TIDAL answered 429";
		else
			try {
				row.alternative = await findAlternative(track);
				if (row.alternative === undefined) row.note = "no streamable alternative found";
				else {
					const where = owned.get(row.alternative.id)?.in;
					if (where) row.alternative.alreadyIn = where.join("; ");
				}
			} catch (error) {
				row.note = String(error);
				if (/\b429\b/.test(String(error))) stoppedByRateLimit = true;
			}
		rows.push(row);
		await pause(1000);
	}

	const placeLink = (place: Place) =>
		`${place.name} #${place.position}: ${place.uuid ? `https://tidal.com/browse/playlist/${place.uuid}` : "https://listen.tidal.com/my-collection/tracks"}`;
	const header = ["In", "Where (playlist #position: link)", "Track", "Artist", "Album", "Length (s)", "ISRC", "TIDAL", "Why", "Alternative", "Alternative artist", "Alternative album", "Alternative length (s)", "Matched by", "Alternative TIDAL", "Already in", "Note"];
	const lines = rows.map((row) =>
		[
			row.source,
			row.where.map(placeLink).join("\n"),
			row.title,
			row.artists,
			row.album,
			row.duration,
			row.isrc,
			`https://tidal.com/browse/track/${row.id}`,
			row.why,
			row.alternative?.title,
			row.alternative?.artists,
			row.alternative?.album,
			row.alternative?.duration,
			row.alternative?.match,
			row.alternative && `https://tidal.com/browse/track/${row.alternative.id}`,
			row.alternative?.alreadyIn,
			row.note,
		]
			.map(csvField)
			.join(","),
	);
	await writeLibraryReport(root, `${unavailableReportName}.csv`, `${String.fromCharCode(0xfeff)}${header.join(",")}\r\n${lines.join("\r\n")}\r\n`);
	await writeLibraryReport(root, `${unavailableReportName}.json`, JSON.stringify({ scanned: sources.map((s) => ({ ...s.source, tracks: s.tracks.length })), rows }, null, 1));
	return {
		playlists: playlists.length,
		unavailable: rows.length,
		withAlternative: rows.filter((row) => row.alternative !== undefined).length,
		alreadyOwned: rows.filter((row) => row.alternative?.alreadyIn !== undefined).length,
		stoppedByRateLimit,
	};
};
