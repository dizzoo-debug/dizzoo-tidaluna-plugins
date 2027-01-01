import { ReactiveStore } from "@luna/core";

/**
 * Whether the Dolby Atmos sign-in was refused by TIDAL (401: expired or revoked). Kept across restarts,
 * so the settings page says so and Atmos-only tracks stop asking TIDAL until the next sign-in.
 */
const storage = ReactiveStore.getStore("@luna/pluginStorage");
// v2: the first version also took a 401 about one track ("Asset is not ready for playback", subStatus
// 4005) for an expired sign-in; a flag it stored is not trusted.
const storageKey = "SongDownloaderDeluxeAtmosExpired.v2";
let expired = (await storage.get<boolean>(storageKey)) ?? false;

export const isAtmosSignInExpired = () => expired;

const save = (value: boolean) => {
	expired = value;
	return storage.set(storageKey, value).catch(() => undefined);
};

/** Returns true when this is news (it was not marked expired before). */
export const markAtmosSignInExpired = async () => {
	if (expired) return false;
	await save(true);
	return true;
};

export const clearAtmosSignInExpired = async () => {
	if (expired) await save(false);
};

/**
 * TIDAL's answer to an expired or revoked Atmos sign-in, as the Atmos module reports it: the token refresh
 * failing ("sign-in expired"), or a 401 about the token itself. A 401 about one track (subStatus 4005,
 * "Asset is not ready for playback", seen 2026-11-14 00:03) only fails that track.
 */
export const isAtmosSignInError = (error: unknown) => {
	const text = String(error);
	if (/sign-?in expired|sign in again/i.test(text)) return true;
	if (/\b4005\b|not ready for playback/i.test(text)) return false;
	return /\b401\b/.test(text) && /token|\b1100[0-9]\b|unauthori[sz]ed/i.test(text);
};
