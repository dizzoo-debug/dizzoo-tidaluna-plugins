import sanitize from "sanitize-filename";

import { randomUUID } from "crypto";
import { createWriteStream } from "fs";
import { access, constants, link, mkdir, rm } from "fs/promises";
import { dirname, join, parse } from "path";
import { pipeline } from "stream/promises";

import type { PlaybackInfo, redux } from "@luna/lib";
import { fetchMediaItemStream, type FetchProgress } from "@luna/lib.native";

import { installPipeErrorGuard } from "./pipeGuard.native";

type DownloadTags = {
	tags: Record<string, string[] | string>;
	coverUrl?: string;
};

const progressByTrack = new Map<string, FetchProgress>();
let downloadQueue = Promise.resolve();

const exists = (path: string) =>
	access(path, constants.F_OK).then(
		() => true,
		() => false,
	);

const resolvePath = (filePath: string | string[]) => (Array.isArray(filePath) ? join(...filePath) : filePath);

// A TIDAL 403 mid-download must fail the download, never crash TIDAL's main process.
installPipeErrorGuard();

// One minute without a single byte from TIDAL counts as stuck (the user's choice, 2026-11-14).
const stallMs = 60_000;

const performDownload = async (
	playbackInfo: PlaybackInfo,
	filePath: string | string[],
	tags: DownloadTags,
	trackId: redux.ItemId,
) => {
	const requestedPath = resolvePath(filePath);
	const parsed = parse(requestedPath);
	const finalPath = join(parsed.dir, sanitize(parsed.base));
	// Unique per download, so another downloader (or another plugin instance) writing the same track
	// can never delete or interleave with this partial file.
	const partialPath = `${finalPath}.${randomUUID().slice(0, 12)}.songdownloader.part`;
	await mkdir(dirname(finalPath), { recursive: true });

	if (await exists(finalPath)) return;

	const progress: FetchProgress = { total: 0, downloaded: 0 };
	progressByTrack.set(String(trackId), progress);

	let watchdog: ReturnType<typeof setInterval> | undefined;
	try {
		const stalled = () => new Error(`No data from TIDAL for ${stallMs / 1000} s; download stopped`);
		let stallTimer: ReturnType<typeof setTimeout> | undefined;
		const source = await Promise.race([
			fetchMediaItemStream(playbackInfo, { progress, tags }),
			new Promise<never>((_, reject) => (stallTimer = setTimeout(() => reject(stalled()), stallMs))),
		]).finally(() => clearTimeout(stallTimer));
		// A stream that stops sending without closing would hold the whole queue: a minute without a byte ends it.
		let lastDownloaded = -1;
		let lastProgressAt = Date.now();
		watchdog = setInterval(() => {
			if (progress.downloaded !== lastDownloaded) {
				lastDownloaded = progress.downloaded ?? 0;
				lastProgressAt = Date.now();
			} else if (Date.now() - lastProgressAt >= stallMs) source.destroy(stalled());
		}, 5000);
		await pipeline(source, createWriteStream(partialPath, { flags: "wx" }));
		// A hard link is atomic and refuses to overwrite an existing destination.
		try {
			await link(partialPath, finalPath);
		} catch (error) {
			// Someone else finished the same file while we were downloading: theirs is complete, keep it.
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		await rm(partialPath, { force: true });
	} catch (error) {
		await rm(partialPath, { force: true }).catch(() => undefined);
		throw error;
	} finally {
		clearInterval(watchdog);
		progressByTrack.delete(String(trackId));
	}
};

export const safeDownload = (
	playbackInfo: PlaybackInfo,
	filePath: string | string[],
	tags: DownloadTags,
	trackId: redux.ItemId,
) => {
	const queued = downloadQueue.then(() => performDownload(playbackInfo, filePath, tags, trackId));
	downloadQueue = queued.catch(() => undefined);
	return queued;
};

export const safeDownloadProgress = (trackId: redux.ItemId) => progressByTrack.get(String(trackId));
