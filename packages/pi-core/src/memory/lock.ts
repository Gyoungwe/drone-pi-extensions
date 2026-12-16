import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

/** Per-directory short advisory lock file (hidden dotfile; ignored by `listMemoryDir`). */
export const MEMORY_LOCK_FILE = ".lock";

const DEFAULT_STALE_MS = 15_000;
const DEFAULT_MAX_ATTEMPTS = 120;
const DEFAULT_RETRY_DELAY_MS = 10;
const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const EXCL_WRITE = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG;
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const HELD_LOCKS = new Set<string>();

export interface MemoryLockOptions {
	readonly staleMs?: number;
	readonly maxAttempts?: number;
	readonly retryDelayMs?: number;
}

interface LockMetadata {
	readonly pid?: unknown;
	readonly at?: unknown;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

function readLockMetadata(lockPath: string): LockMetadata | null {
	try {
		const raw = readFileSync(lockPath, "utf8").trim();
		if (!raw) return null;
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as LockMetadata) : null;
	} catch {
		return null;
	}
}

function isStaleLock(lockPath: string, st: Stats, staleMs: number): boolean {
	const now = Date.now();
	if (now - st.mtimeMs > staleMs) return true;
	const meta = readLockMetadata(lockPath);
	if (!meta) return false;
	if (typeof meta.at === "number" && Number.isFinite(meta.at) && now - meta.at > staleMs) return true;
	if (
		typeof meta.pid === "number" &&
		Number.isInteger(meta.pid) &&
		meta.pid > 0 &&
		meta.pid !== process.pid &&
		!isPidAlive(meta.pid)
	) {
		return true;
	}
	return false;
}

function releaseLockIfOwned(lockPath: string, identity: Stats): void {
	try {
		const current = lstatSync(lockPath);
		if (current.isFile() && current.dev === identity.dev && current.ino === identity.ino) {
			unlinkSync(lockPath);
		}
	} catch {
		// Lock already removed.
	}
}

function tryReclaimStaleLock(lockPath: string, staleMs: number): boolean {
	let st: Stats | undefined;
	try {
		st = lstatSync(lockPath);
	} catch {
		return true;
	}
	if (st.isSymbolicLink()) throw new Error(`Refusing symlinked memory lock: ${lockPath}`);
	if (!st.isFile()) throw new Error(`Expected regular file for memory lock: ${lockPath}`);
	if (!isStaleLock(lockPath, st, staleMs)) return false;
	releaseLockIfOwned(lockPath, st);
	return true;
}

/**
 * Execute `fn` while holding an exclusive per-directory lock (`<dir>/.lock`).
 * Re-entrant within the same JS call stack so nested store/revision helpers never self-deadlock.
 */
export function withMemoryDirLock<T>(dir: string, fn: () => T, options: MemoryLockOptions = {}): T {
	const key = resolve(dir);
	if (HELD_LOCKS.has(key)) return fn();
	mkdirSync(dir, { recursive: true });
	const lockPath = join(dir, MEMORY_LOCK_FILE);
	const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
	const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		try {
			const fd = openSync(lockPath, EXCL_WRITE, 0o600);
			let identity: Stats;
			try {
				writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
				identity = fstatSync(fd);
			} finally {
				closeSync(fd);
			}
			HELD_LOCKS.add(key);
			try {
				return fn();
			} finally {
				HELD_LOCKS.delete(key);
				releaseLockIfOwned(lockPath, identity);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (tryReclaimStaleLock(lockPath, staleMs)) continue;
			Atomics.wait(WAIT_BUFFER, 0, 0, retryDelayMs);
		}
	}
	throw new Error(`Timed out acquiring memory directory lock: ${lockPath}`);
}
