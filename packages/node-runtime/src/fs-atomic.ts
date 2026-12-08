import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface AtomicWriteOptions {
	readonly mkdir?: boolean;
	readonly mode?: number;
	readonly flag?: string;
	readonly verify?: boolean;
	readonly verifyError?: string;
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

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY"]);
const MAX_RENAME_RETRIES = 3;

async function renameWithRetry(src: string, dst: string): Promise<void> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			await rename(src, dst);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= MAX_RENAME_RETRIES) throw error;
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 15 * (attempt + 1)));
		}
	}
}

function renameSyncWithRetry(src: string, dst: string): void {
	for (let attempt = 0; ; attempt += 1) {
		try {
			renameSync(src, dst);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= MAX_RENAME_RETRIES) throw error;
		}
	}
}

export async function writeFileAtomic(
	filePath: string,
	content: string | Uint8Array,
	options: AtomicWriteOptions = {},
): Promise<void> {
	if (options.mkdir) await mkdir(dirname(filePath), { recursive: true });
	const tmp = tempPath(filePath);
	try {
		await writeFile(tmp, content, optsFor(content, options));
		await renameWithRetry(tmp, filePath);
	} catch (error) {
		await unlink(tmp).catch(() => undefined);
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
	if (options.mkdir) mkdirSync(dirname(filePath), { recursive: true });
	const tmp = tempPath(filePath);
	try {
		writeFileSync(tmp, content, optsFor(content, options));
		renameSyncWithRetry(tmp, filePath);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Best-effort cleanup.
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
