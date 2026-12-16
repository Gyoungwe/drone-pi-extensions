import { randomUUID } from "node:crypto";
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
import { hostname } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface FileLockOptions {
	timeoutMs?: number;
	staleMs?: number;
}

interface Holder {
	token: string;
	pid: number;
	host: string;
	createdAt: string;
}

interface Snapshot {
	stat: Stats;
	owner?: Holder;
}

function code(error: unknown) {
	return (error as NodeJS.ErrnoException).code;
}

function transient(error: unknown) {
	return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code(error) ?? "");
}

function parse(raw: string): Holder | undefined {
	if (!raw.trim()) return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		if (!value || typeof value !== "object") return undefined;
		const rec = value as Record<string, unknown>;
		if (
			typeof rec.token === "string" &&
			rec.token.length > 0 &&
			typeof rec.host === "string" &&
			typeof rec.createdAt === "string" &&
			typeof rec.pid === "number" &&
			Number.isSafeInteger(rec.pid) &&
			rec.pid > 0
		) {
			return { token: rec.token, pid: rec.pid, host: rec.host, createdAt: rec.createdAt };
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return undefined;
}

function same(left: Stats, right: Stats) {
	return left.ino === right.ino && left.dev === right.dev;
}

function inspect(path: string): Snapshot | undefined {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1 || stat.size > 4096) {
			throw new Error(`Unsafe lock: ${path}`);
		}
		if (stat.nlink === 0) return undefined;
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		const fd = openSync(path, flags);
		try {
			const opened = fstatSync(fd);
			if (!opened.isFile() || !same(stat, opened)) return undefined;
			return { stat: opened, owner: parse(readFileSync(fd, "utf8")) };
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		const errCode = code(error);
		if (errCode === "ENOENT") return undefined;
		if (errCode === "ELOOP") throw new Error(`Unsafe lock: ${path}`, { cause: error });
		throw error;
	}
}

function pause() {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}

function release(path: string, expected: Snapshot) {
	const end = Date.now() + 1000;
	for (;;) {
		try {
			const current = inspect(path);
			if (current && same(current.stat, expected.stat) && current.owner?.token === expected.owner?.token)
				unlinkSync(path);
			return;
		} catch (error) {
			if (code(error) === "ENOENT") return;
			if (!transient(error) || Date.now() >= end) throw error;
			pause();
		}
	}
}

function abandoned(snapshot: Snapshot, staleMs: number): boolean {
	const { owner, stat } = snapshot;
	const now = Date.now();
	if (now - stat.mtimeMs >= staleMs) return true;
	if (!owner) return false;
	const createdAtMs = Date.parse(owner.createdAt);
	if (Number.isFinite(createdAtMs) && now - createdAtMs >= staleMs) return true;
	if (owner.host !== hostname() || owner.pid === process.pid) return false;
	try {
		process.kill(owner.pid, 0);
		return false;
	} catch (error) {
		if (code(error) === "EPERM") return false;
		if (code(error) === "ESRCH") return true;
		throw error;
	}
}

function create(path: string): Snapshot {
	const owner: Holder = {
		token: randomUUID(),
		pid: process.pid,
		host: hostname(),
		createdAt: new Date().toISOString(),
	};
	const fd = openSync(path, "wx", 0o600);
	try {
		const stat = fstatSync(fd);
		try {
			writeFileSync(fd, JSON.stringify(owner));
			return { stat, owner };
		} catch (error) {
			try {
				if (same(stat, lstatSync(path))) unlinkSync(path);
			} catch {
				// Best-effort cleanup of partially written lock file.
			}
			throw error;
		}
	} finally {
		closeSync(fd);
	}
}

function attempt(path: string, staleMs: number, allowReclaim = true): Snapshot | undefined {
	try {
		return create(path);
	} catch (error) {
		if (code(error) !== "EEXIST") throw error;
	}
	const observed = inspect(path);
	if (!observed || !abandoned(observed, staleMs)) return undefined;
	if (!allowReclaim) {
		release(path, observed);
		return undefined;
	}
	const guard = `${path}.reclaim`;
	const claim = attempt(guard, staleMs, false);
	if (!claim) return undefined;
	try {
		release(path, observed);
	} finally {
		release(guard, claim);
	}
	return undefined;
}

function acquisition(path: string, options: FileLockOptions) {
	mkdirSync(dirname(path), { recursive: true });
	const deadline = performance.now() + (options.timeoutMs ?? 10000);
	return () => {
		try {
			const lock = attempt(path, options.staleMs ?? 30000);
			if (lock) return lock;
		} catch (error) {
			if (!transient(error)) throw error;
		}
		if (performance.now() >= deadline) throw new Error(`File lock timeout: ${path}`);
		return undefined;
	};
}

export function withFileLockSync<Result>(
	path: string,
	fn: () => Result,
	options: FileLockOptions = {},
): Result {
	const acquire = acquisition(path, options);
	let lock = acquire();
	while (!lock) {
		pause();
		lock = acquire();
	}
	try {
		return fn();
	} finally {
		release(path, lock);
	}
}

export async function withFileLock<Result>(
	path: string,
	fn: () => Promise<Result> | Result,
	options: FileLockOptions = {},
): Promise<Result> {
	const acquire = acquisition(path, options);
	let lock = acquire();
	while (!lock) {
		await delay(5);
		lock = acquire();
	}
	try {
		return await fn();
	} finally {
		release(path, lock);
	}
}
