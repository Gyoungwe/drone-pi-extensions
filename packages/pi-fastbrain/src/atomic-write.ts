import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface AtomicWriteSyncOptions {
	mode?: number;
	mkdir?: boolean;
	dirMode?: number;
}

export interface AtomicWriteOptions extends AtomicWriteSyncOptions {
	beforeCommit?: () => Promise<void>;
}

const tempPathFor = (targetPath: string) =>
	join(dirname(targetPath), `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);

const writeOpts = (data: string | Uint8Array, mode?: number) =>
	typeof data === "string" ? { encoding: "utf8" as const, mode, flag: "wx" } : { mode, flag: "wx" };

const mkdirOpts = (dirMode?: number) =>
	dirMode !== undefined ? { recursive: true as const, mode: dirMode } : { recursive: true as const };

const WIN_RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const WIN_RENAME_DELAYS_MS = [10, 20, 40, 80, 160];

function isRetryableWinRename(err: unknown): boolean {
	if (process.platform !== "win32" || !err || typeof err !== "object") return false;
	return WIN_RENAME_RETRY_CODES.has(String((err as NodeJS.ErrnoException).code));
}

async function renameWithWinRetry(from: string, to: string): Promise<void> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			await rename(from, to);
			return;
		} catch (err) {
			const delay = WIN_RENAME_DELAYS_MS[attempt];
			if (delay === undefined || !isRetryableWinRename(err)) throw err;
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
}

function renameSyncWithWinRetry(from: string, to: string): void {
	let sleepBuf: Int32Array | undefined;
	for (let attempt = 0; ; attempt += 1) {
		try {
			renameSync(from, to);
			return;
		} catch (err) {
			const delay = WIN_RENAME_DELAYS_MS[attempt];
			if (delay === undefined || !isRetryableWinRename(err)) throw err;
			sleepBuf ??= new Int32Array(new SharedArrayBuffer(4));
			Atomics.wait(sleepBuf, 0, 0, delay);
		}
	}
}

/** 同目录唯一 `.tmp`（`pid + randomBytes` + `wx`）+ `rename` 原子写，保留 `mode`，失败清理残留。 */
export async function atomicWriteFile(
	targetPath: string,
	data: string | Uint8Array,
	options: AtomicWriteOptions = {},
): Promise<void> {
	if (options.mkdir !== false) await mkdir(dirname(targetPath), mkdirOpts(options.dirMode));
	const tmp = tempPathFor(targetPath);
	try {
		await writeFile(tmp, data, writeOpts(data, options.mode));
		if (options.mode !== undefined) await chmod(tmp, options.mode);
		await options.beforeCommit?.();
		await renameWithWinRetry(tmp, targetPath);
	} catch (err) {
		const [cleanup] = await Promise.allSettled([rm(tmp, { force: true })]);
		if (cleanup.status === "rejected") {
			throw new AggregateError([err, cleanup.reason], "Atomic write and temporary cleanup failed");
		}
		throw err;
	}
}

/** `atomicWriteFile` 的同步版本。 */
export function atomicWriteFileSync(
	targetPath: string,
	data: string | Uint8Array,
	options: AtomicWriteSyncOptions = {},
): void {
	if (options.mkdir !== false) mkdirSync(dirname(targetPath), mkdirOpts(options.dirMode));
	const tmp = tempPathFor(targetPath);
	try {
		writeFileSync(tmp, data, writeOpts(data, options.mode));
		if (options.mode !== undefined) chmodSync(tmp, options.mode);
		renameSyncWithWinRetry(tmp, targetPath);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch (cleanupErr) {
			throw new AggregateError([err, cleanupErr], "Atomic write and temporary cleanup failed");
		}
		throw err;
	}
}
