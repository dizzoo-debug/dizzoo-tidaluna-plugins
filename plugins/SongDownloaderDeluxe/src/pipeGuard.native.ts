import { Readable } from "stream";

/**
 * TidaLuna's FLAC tagger is connected with Readable.pipe(), and Node does not forward source errors
 * through pipe(). A TIDAL 403 on the audio URL then has no listener and crashes Electron's main
 * process ("A JavaScript error occurred in the main process", seen 2026-11-13). The earlier guard was
 * patched in only while one of our downloads ran and dropped its listener when the tagger closed, so
 * an error arriving outside that window still crashed TIDAL.
 *
 * Installed once per process and kept (Luna's bundle is minified, so the tagger cannot be recognised
 * by name): a piped source whose error nobody else listens to hands it to its destination, where
 * pipeline() or the owner's error handler reports it. An error someone already handles is left alone.
 */
export const installPipeErrorGuard = () => {
	// The mark sits on pipe() itself: each plugin (re)load can run in its own context with its own
	// globalThis while Readable.prototype is shared, so a globalThis flag let every reload wrap pipe()
	// again (seen 2026-11-14: "11 error listeners added", MaxListenersExceededWarning on every download).
	// v2: the first version could throw the error again at a destination nobody listened to.
	const key = Symbol.for("SongDownloaderDeluxe.pipeErrorGuard.v2");
	type MarkedPipe = typeof Readable.prototype.pipe & { [key: symbol]: boolean | undefined };
	if ((Readable.prototype.pipe as MarkedPipe)[key]) return;
	const originalPipe = Readable.prototype.pipe;
	const guardedPipe = function (this: Readable, destination: NodeJS.WritableStream, options?: { end?: boolean }) {
		const result = originalPipe.call(this, destination, options);
		const target = destination as unknown as { destroy?: (cause?: Error) => void; destroyed?: boolean; listenerCount?: (event: string) => number };
		this.on("error", (error: Error) => {
			if (this.listenerCount("error") > 1) return;
			if (typeof target.destroy !== "function" || target.destroyed) return;
			// pipe() keeps its own "error" listener on the destination and throws the error again when it is
			// the only one: a destination nobody listens to is ended without the error (the 403 crash of
			// 2026-11-14 with "Writable.onerror" in the stack came from forwarding it there).
			if ((target.listenerCount?.("error") ?? 0) > 1) target.destroy(error);
			else target.destroy();
		});
		return result;
	} as MarkedPipe;
	guardedPipe[key] = true;
	Readable.prototype.pipe = guardedPipe;
};
