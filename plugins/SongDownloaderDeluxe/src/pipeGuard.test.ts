import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { installPipeErrorGuard } from "./pipeGuard.native";

async function* failing() {
	yield Buffer.from("fLaC");
	throw new Error("403 Forbidden");
}
const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

const main = async () => {
	installPipeErrorGuard();
	const guarded = Readable.prototype.pipe;
	// A second plugin load, even with its own globalThis, must not wrap pipe() again.
	const flag = Symbol.for("SongDownloaderDeluxe.pipeErrorGuard.v2");
	delete (globalThis as unknown as Record<symbol, unknown>)[flag];
	installPipeErrorGuard();
	assert.equal(Readable.prototype.pipe, guarded);
	const once = new PassThrough();
	once.pipe(new PassThrough());
	assert.equal(once.listenerCount("error"), 1);
	const dir = await mkdtemp(join(tmpdir(), "pipe-guard-"));
	let crashed: unknown;
	const onUncaught = (error: unknown) => (crashed = error);
	process.on("uncaughtException", onUncaught);
	try {
		// Luna's tagging path, as our download uses it: Readable.from(...).pipe(tagger), then pipeline(tagger, file).
		const tagger = Readable.from(failing(), { objectMode: false }).pipe(new PassThrough());
		await assert.rejects(pipeline(tagger, createWriteStream(join(dir, "a.part"))), /403/);

		// Luna's own MediaItem.download: source.pipe(tagger).pipe(file).on("error", reject).
		const file = createWriteStream(join(dir, "b.part"));
		await assert.rejects(
			new Promise((resolve, reject) => {
				Readable.from(failing(), { objectMode: false }).pipe(new PassThrough()).pipe(file).on("finish", resolve).on("error", reject);
			}),
			/403/,
		);

		// Nobody listens at the end of the chain: no crash (pipe() would throw the error again there).
		const lonely = new PassThrough();
		Readable.from(failing(), { objectMode: false }).pipe(new PassThrough()).pipe(lonely);
		const lonelyDirect = new PassThrough();
		Readable.from(failing(), { objectMode: false }).pipe(lonelyDirect);
		await pause();
		assert.equal(lonely.destroyed, true);
		assert.equal(lonelyDirect.destroyed, true);

		// A source whose error is already handled keeps its own handling; the destination is not touched.
		let handled: unknown;
		const handledSource = Readable.from(failing(), { objectMode: false });
		handledSource.on("error", (error) => (handled = error));
		const untouched = new PassThrough();
		handledSource.pipe(untouched);
		await pause();
		assert.match(String(handled), /403/);
		assert.equal(untouched.destroyed, false);

		// A successful pipe still delivers everything.
		const chunks: Buffer[] = [];
		const sink = new PassThrough();
		sink.on("data", (chunk: Buffer) => chunks.push(chunk));
		await pipeline(Readable.from([Buffer.from("ab"), Buffer.from("cd")]).pipe(new PassThrough()), sink);
		assert.equal(Buffer.concat(chunks).toString(), "abcd");

		await pause();
		assert.equal(crashed, undefined);
	} finally {
		process.off("uncaughtException", onUncaught);
		await rm(dir, { recursive: true, force: true });
	}
	console.log("pipe guard tests passed");
};

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
