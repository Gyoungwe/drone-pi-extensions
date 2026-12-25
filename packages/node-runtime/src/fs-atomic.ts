import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface AtomicWriteOptions {
	readonly dirMode?: number;
	readonly exactMode?: boolean;
	readonly windowsRetry?: boolean;
	readonly mkdir?: boolean;
	readonly mode?: number;
	readonly flag?: string;
	readonly verify?: boolean;
	readonly verifyError?: string;
}

interface AsyncOptions extends AtomicWriteOptions {
	readonly beforeCommit?: () => Promise<void>;
	readonly renameImpl?: (from: string, to: string) => Promise<void>;
}

export interface AtomicJsonWriteOptions extends AtomicWriteOptions {
	readonly indent?: string | number;
}

const tempPath = (p: string) => `${p}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
const optsFor = (data: string | Uint8Array, opts: AtomicWriteOptions) => ({
	flag: opts.flag ?? "wx",
	...(opts.mode !== undefined ? { mode: opts.mode } : {}),
	...(typeof data === "string" ? { encoding: "utf8" as const } : {}),
});
const checkEqual = (actual: string | Buffer, expected: string | Uint8Array, path: string, err?: string) => {
	const ok =
		typeof expected === "string" ? actual === expected : Buffer.compare(actual as Buffer, expected) === 0;
	if (!ok) throw new Error(err ?? `Atomic write verification failed for ${path}`);
};

interface RenameOptions extends Pick<AsyncOptions, "renameImpl" | "windowsRetry"> {
	retryAccessDenied?: boolean;
	attempts?: number;
	delayMs?: number;
}

function retryDelay(error: unknown, attempt: number, options: RenameOptions): number {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	const windows = options.windowsRetry;
	if (windows && process.platform !== "win32") throw error;
	if (code !== "EPERM" && code !== "EBUSY" && !(code === "EACCES" && (windows || options.retryAccessDenied)))
		throw error;
	if (attempt >= (options.attempts ?? (windows ? 6 : 4))) throw error;
	return windows ? 10 * 2 ** (attempt - 1) : (options.delayMs ?? 15) * attempt;
}

export async function renameWithRetry(src: string, dst: string, options: RenameOptions = {}) {
	const move = options.renameImpl ?? rename;
	for (let attempt = 1; ; attempt++) {
		try {
			await move(src, dst);
			return;
		} catch (error) {
			const delay = retryDelay(error, attempt, options);
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
}

function renameSyncWithRetry(src: string, dst: string, options: AtomicWriteOptions) {
	for (let attempt = 1; ; attempt++) {
		try {
			renameSync(src, dst);
			return;
		} catch (error) {
			const delay = retryDelay(error, attempt, options);
			if (options.windowsRetry) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
		}
	}
}

export async function writeFileAtomic(
	filePath: string,
	content: string | Uint8Array,
	options: AsyncOptions = {},
): Promise<void> {
	if (options.mkdir) await mkdir(dirname(filePath), { recursive: true, mode: options.dirMode });
	const tmp = tempPath(filePath);
	try {
		await writeFile(tmp, content, optsFor(content, options));
		if (options.mode !== undefined && process.platform !== "win32") await chmod(tmp, options.mode);
		await options.beforeCommit?.();
		await renameWithRetry(tmp, filePath, options);
	} catch (error) {
		try {
			await rm(tmp, { force: true });
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "Atomic write and temporary cleanup failed");
		}
		throw error;
	}
	if (options.verify) {
		const actual = typeof content === "string" ? await readFile(filePath, "utf8") : await readFile(filePath);
		checkEqual(actual, content, filePath, options.verifyError);
	}
}

export function writeFileAtomicSync(
	filePath: string,
	content: string | Uint8Array,
	options: AtomicWriteOptions = {},
): void {
	if (options.mkdir) mkdirSync(dirname(filePath), { recursive: true, mode: options.dirMode });
	const tmp = tempPath(filePath);
	try {
		writeFileSync(tmp, content, optsFor(content, options));
		if (options.mode !== undefined && process.platform !== "win32") chmodSync(tmp, options.mode);
		renameSyncWithRetry(tmp, filePath, options);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "Atomic write and temporary cleanup failed");
		}
		throw error;
	}
	if (options.verify) {
		const actual = typeof content === "string" ? readFileSync(filePath, "utf8") : readFileSync(filePath);
		checkEqual(actual, content, filePath, options.verifyError);
	}
}

export const writeJsonAtomic = (p: string, v: unknown, o: AtomicJsonWriteOptions = {}): Promise<void> =>
	writeFileAtomic(p, `${JSON.stringify(v, null, o.indent ?? 2)}\n`, o);

export const writeJsonAtomicSync = (p: string, v: unknown, o: AtomicJsonWriteOptions = {}): void =>
	writeFileAtomicSync(p, `${JSON.stringify(v, null, o.indent ?? 2)}\n`, o);
