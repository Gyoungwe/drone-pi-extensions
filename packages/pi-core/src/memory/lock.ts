import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

/** Per-directory short advisory lock file (hidden dotfile; ignored by `listMemoryDir`). */
export const MEMORY_LOCK_FILE = ".lock";
const RECLAIM_LOCK_FILE = ".reclaim.lock";

const DEFAULT_STALE_MS = 15_000;
const DEFAULT_MAX_ATTEMPTS = 120;
const DEFAULT_RETRY_DELAY_MS = 10;
const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const EXCL_WRITE = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG;
const READ_NOFOLLOW = constants.O_RDONLY | NOFOLLOW_FLAG;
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
	readonly token?: unknown;
}

interface LockIdentity {
	readonly dev: number;
	readonly ino: number;
	readonly token?: string;
}

interface InspectedLock {
	readonly st: Stats;
	readonly meta: LockMetadata | null;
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

function parseMetadata(raw: string): LockMetadata | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as LockMetadata) : null;
	} catch {
		return null;
	}
}

function inspectLock(lockPath: string): InspectedLock | "missing" {
	let lstat: Stats;
	try {
		lstat = lstatSync(lockPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
		throw error;
	}
	if (lstat.isSymbolicLink()) throw new Error(`Refusing symlinked memory lock: ${lockPath}`);
	if (!lstat.isFile()) throw new Error(`Expected regular file for memory lock: ${lockPath}`);
	let fd: number;
	try {
		fd = openSync(lockPath, READ_NOFOLLOW);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return "missing";
		if (code === "ELOOP") throw new Error(`Refusing symlinked memory lock: ${lockPath}`);
		throw error;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error(`Expected regular file for memory lock: ${lockPath}`);
		const raw = readFileSync(fd, "utf8");
		return { st, meta: parseMetadata(raw) };
	} finally {
		closeSync(fd);
	}
}

function isStaleLock(st: Stats, meta: LockMetadata | null, staleMs: number): boolean {
	const now = Date.now();
	if (now - st.mtimeMs > staleMs) return true;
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

function matchesIdentity(current: InspectedLock, expected: LockIdentity): boolean {
	if (current.st.dev !== expected.dev || current.st.ino !== expected.ino) return false;
	if (expected.token !== undefined && current.meta?.token !== expected.token) return false;
	return true;
}

function releaseLockIfOwned(lockPath: string, expected: LockIdentity): boolean {
	try {
		const current = inspectLock(lockPath);
		if (current === "missing") return true;
		if (!matchesIdentity(current, expected)) return false;
		unlinkSync(lockPath);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function createLockFile(lockPath: string): LockIdentity {
	const token = randomUUID();
	const fd = openSync(lockPath, EXCL_WRITE, 0o600);
	try {
		writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
		const st = fstatSync(fd);
		return { dev: st.dev, ino: st.ino, token };
	} catch (error) {
		try {
			unlinkSync(lockPath);
		} catch {
			// Best-effort cleanup of partially created lock file.
		}
		throw error;
	} finally {
		closeSync(fd);
	}
}

function isWindowsTransientLockError(error: unknown): boolean {
	if (process.platform !== "win32") return false;
	const code = (error as NodeJS.ErrnoException).code;
	return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function inspectLockOrTransient(lockPath: string): InspectedLock | "missing" | "transient" {
	try {
		return inspectLock(lockPath);
	} catch (error) {
		if (isWindowsTransientLockError(error)) return "transient";
		throw error;
	}
}

function tryReclaimStaleLock(lockPath: string, reclaimPath: string, staleMs: number): boolean {
	const observed = inspectLockOrTransient(lockPath);
	if (observed === "missing") return true;
	if (observed === "transient") return false;
	if (!isStaleLock(observed.st, observed.meta, staleMs)) return false;

	let reclaimIdentity: LockIdentity;
	try {
		reclaimIdentity = createLockFile(reclaimPath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EEXIST") return false;
		try {
			const guard = inspectLockOrTransient(reclaimPath);
			if (guard !== "missing" && guard !== "transient" && isStaleLock(guard.st, guard.meta, staleMs)) {
				const token = typeof guard.meta?.token === "string" ? guard.meta.token : undefined;
				releaseLockIfOwned(reclaimPath, { dev: guard.st.dev, ino: guard.st.ino, token });
			}
		} catch {
			// Another contender is actively reclaiming; back off and retry.
		}
		return false;
	}

	try {
		const current = inspectLockOrTransient(lockPath);
		if (current === "missing") return true;
		if (current === "transient") return false;
		if (!isStaleLock(current.st, current.meta, staleMs)) return false;
		const token = typeof current.meta?.token === "string" ? current.meta.token : undefined;
		return releaseLockIfOwned(lockPath, { dev: current.st.dev, ino: current.st.ino, token });
	} finally {
		releaseLockIfOwned(reclaimPath, reclaimIdentity);
	}
}

function canonicalDirKey(dir: string): string {
	mkdirSync(dir, { recursive: true });
	try {
		return realpathSync(dir);
	} catch {
		return resolve(dir);
	}
}

function isRetryableAcquireError(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "EEXIST" || isWindowsTransientLockError(error);
}

function acquireMemoryLock(
	lockPath: string,
	reclaimPath: string,
	staleMs: number,
	maxAttempts: number,
	retryDelayMs: number,
): LockIdentity {
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		try {
			return createLockFile(lockPath);
		} catch (error) {
			if (!isRetryableAcquireError(error)) throw error;
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST" && tryReclaimStaleLock(lockPath, reclaimPath, staleMs)) continue;
			Atomics.wait(WAIT_BUFFER, 0, 0, retryDelayMs);
		}
	}
	throw new Error(`Timed out acquiring memory directory lock: ${lockPath}`);
}

/**
 * Execute `fn` while holding an exclusive per-directory lock (`<dir>/.lock`).
 * Re-entrant within the same JS call stack (canonicalized by realpath) so nested helpers never self-deadlock.
 */
export function withMemoryDirLock<T>(dir: string, fn: () => T, options: MemoryLockOptions = {}): T {
	const key = canonicalDirKey(dir);
	if (HELD_LOCKS.has(key)) return fn();
	const lockPath = join(key, MEMORY_LOCK_FILE);
	const reclaimPath = join(key, RECLAIM_LOCK_FILE);
	const identity = acquireMemoryLock(
		lockPath,
		reclaimPath,
		options.staleMs ?? DEFAULT_STALE_MS,
		options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
		options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
	);
	HELD_LOCKS.add(key);
	try {
		return fn();
	} finally {
		HELD_LOCKS.delete(key);
		releaseLockIfOwned(lockPath, identity);
	}
}
