import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultAgentDirectory } from "./settings.js";

export const USAGE_STATS_VERSION = 1 as const;
export const USAGE_STATS_MAX_ENTRIES = 500;

export type UsageCategory = "skills" | "tools" | "ui";

export interface UsageCounter {
	count: number;
	lastUsedAt: string;
}

export interface UsageStatsSnapshot {
	version: 1;
	skills: Record<string, UsageCounter>;
	tools: Record<string, UsageCounter>;
	ui: Record<string, UsageCounter>;
}

export interface RecordUsageOptions {
	filePath?: string;
	now?: Date;
	maxEntries?: number;
}

const SAFE_KEY_RE = /^[a-zA-Z0-9._:@-]{1,80}$/;
const VALID_CATEGORIES = new Set<UsageCategory>(["skills", "tools", "ui"]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype", "."]);
const SKILL_PATH_RE = /(?:^|[/\\])skills[/\\]([a-zA-Z0-9._-]{1,64})[/\\]SKILL\.md$/i;
const LOCK_STALE_MS = 5_000;
const LOCK_ATTEMPTS = 80;
const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;

function emptySnapshot(): UsageStatsSnapshot {
	return { version: USAGE_STATS_VERSION, skills: {}, tools: {}, ui: {} };
}

function normalizeMaxEntries(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1
		? Math.floor(value)
		: USAGE_STATS_MAX_ENTRIES;
}

export function usageStatsPath(agentDir: string = defaultAgentDirectory()): string {
	return join(agentDir, "drone", "usage-stats.json");
}

export function sanitizeUsageKey(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!SAFE_KEY_RE.test(trimmed) || trimmed.includes("..") || RESERVED_KEYS.has(trimmed)) return undefined;
	return trimmed;
}

export function extractSkillNameFromPath(inputPath: unknown): string | undefined {
	if (typeof inputPath !== "string") return undefined;
	const match = SKILL_PATH_RE.exec(inputPath.trim());
	return match ? sanitizeUsageKey(match[1]) : undefined;
}

function assertNoSymlink(targetPath: string, expected?: "file" | "dir"): void {
	try {
		const st = lstatSync(targetPath);
		if (st.isSymbolicLink()) {
			throw new Error(`Refusing symlinked usage-stats path: ${targetPath}`);
		}
		if (expected === "dir" && !st.isDirectory()) {
			throw new Error(`Expected directory for usage-stats path: ${targetPath}`);
		}
		if (expected === "file" && !st.isFile()) {
			throw new Error(`Expected regular file for usage-stats path: ${targetPath}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
}

function assertSafeTargetPath(filePath: string): void {
	const resolved = resolve(filePath);
	const root = parse(resolved).root;
	const dir = dirname(resolved);
	assertNoSymlink(dir, "dir");
	// Walk ancestors up to depth 2; skip direct children of filesystem root (e.g. macOS /tmp -> /private/tmp, /var -> /private/var).
	let cur = dirname(dir);
	while (cur !== root && dirname(cur) !== root) {
		assertNoSymlink(cur, "dir");
		const next = dirname(cur);
		if (next === cur) break;
		cur = next;
	}
	assertNoSymlink(resolved, "file");
}

function normalizeBucket(raw: unknown, maxEntries: number): Record<string, UsageCounter> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const cap = normalizeMaxEntries(maxEntries);
	const entries: Array<[string, UsageCounter]> = [];
	for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
		const safeKey = sanitizeUsageKey(key);
		if (!safeKey || !val || typeof val !== "object" || Array.isArray(val)) continue;
		const rec = val as Record<string, unknown>;
		const count =
			typeof rec.count === "number" && Number.isFinite(rec.count) && rec.count > 0
				? Math.floor(rec.count)
				: 0;
		const lastUsedAt = typeof rec.lastUsedAt === "string" && rec.lastUsedAt.length > 0 ? rec.lastUsedAt : "";
		if (count > 0 && lastUsedAt) entries.push([safeKey, { count, lastUsedAt }]);
	}
	if (entries.length > cap) {
		entries.sort((a, b) => b[1].lastUsedAt.localeCompare(a[1].lastUsedAt) || b[1].count - a[1].count);
		entries.length = cap;
	}
	return Object.fromEntries(entries);
}

export function readUsageStats(
	filePath: string = usageStatsPath(),
	maxEntries = USAGE_STATS_MAX_ENTRIES,
): UsageStatsSnapshot {
	assertSafeTargetPath(filePath);
	let fd: number;
	try {
		fd = openSync(filePath, constants.O_RDONLY | NOFOLLOW_FLAG);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return emptySnapshot();
		if (code === "ELOOP") throw new Error(`Refusing symlinked usage-stats path: ${filePath}`);
		throw error;
	}
	let raw: string;
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`Expected regular file for usage-stats path: ${filePath}`);
		raw = readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptySnapshot();
		const rec = parsed as Record<string, unknown>;
		const cap = normalizeMaxEntries(maxEntries);
		return {
			version: USAGE_STATS_VERSION,
			skills: normalizeBucket(rec.skills, cap),
			tools: normalizeBucket(rec.tools, cap),
			ui: normalizeBucket(rec.ui, cap),
		};
	} catch {
		return emptySnapshot();
	}
}

function withFileLock<T>(lockPath: string, fn: () => T): T {
	for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
		try {
			const fd = openSync(
				lockPath,
				constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG,
				0o600,
			);
			let identity: Stats;
			try {
				identity = fstatSync(fd);
			} finally {
				closeSync(fd);
			}
			try {
				return fn();
			} finally {
				try {
					const current = lstatSync(lockPath);
					if (current.isFile() && current.dev === identity.dev && current.ino === identity.ino) {
						unlinkSync(lockPath);
					}
				} catch {
					// Lock already removed.
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let st: Stats | undefined;
			try {
				st = lstatSync(lockPath);
			} catch {
				// Lock removed between EEXIST and lstat; retry next iteration.
			}
			if (st?.isSymbolicLink()) {
				throw new Error(`Refusing symlinked usage-stats lock: ${lockPath}`);
			}
			if (st && !st.isFile()) {
				throw new Error(`Expected regular file for usage-stats lock: ${lockPath}`);
			}
			if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
				try {
					unlinkSync(lockPath);
				} catch {
					// Contended stale lock cleanup; retry next iteration.
				}
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
	}
	throw new Error(`Timed out acquiring usage-stats lock: ${lockPath}`);
}

export function recordUsageStat(
	category: UsageCategory,
	name: string,
	options: RecordUsageOptions = {},
): UsageStatsSnapshot {
	if (!VALID_CATEGORIES.has(category)) throw new Error(`Invalid usage stat category: ${String(category)}.`);
	const safeKey = sanitizeUsageKey(name);
	if (!safeKey) throw new Error(`Invalid usage stat key for ${category}.`);
	const filePath = options.filePath ?? usageStatsPath();
	const dir = dirname(filePath);
	const maxEntries = normalizeMaxEntries(options.maxEntries);
	assertSafeTargetPath(filePath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertSafeTargetPath(filePath);

	return withFileLock(`${filePath}.lock`, () => {
		assertSafeTargetPath(filePath);
		const snapshot = readUsageStats(filePath, maxEntries);
		const bucket = snapshot[category];
		const prev = Object.hasOwn(bucket, safeKey) ? bucket[safeKey] : undefined;
		bucket[safeKey] = {
			count: (prev?.count ?? 0) + 1,
			lastUsedAt: (options.now ?? new Date()).toISOString(),
		};
		snapshot[category] = normalizeBucket(bucket, maxEntries);
		const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		let createdTmp = false;
		try {
			const fd = openSync(
				tmpPath,
				constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG,
				0o600,
			);
			createdTmp = true;
			try {
				writeFileSync(fd, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
				if (process.platform !== "win32") fchmodSync(fd, 0o600);
			} finally {
				closeSync(fd);
			}
			assertSafeTargetPath(filePath);
			renameSync(tmpPath, filePath);
			createdTmp = false;
			return snapshot;
		} finally {
			if (createdTmp) {
				try {
					unlinkSync(tmpPath);
				} catch {
					// Best-effort cleanup of temp file.
				}
			}
		}
	});
}

function tryRecord(category: UsageCategory, name: string | undefined, filePath?: string): void {
	if (!name) return;
	try {
		recordUsageStat(category, name, filePath ? { filePath } : undefined);
	} catch {
		// Passive telemetry must never interrupt tool execution.
	}
}

export function registerUsageStatsObserver(pi: ExtensionAPI, options: { filePath?: string } = {}): void {
	pi.on("tool_call", (event) => {
		try {
			if (!event || typeof event !== "object") return undefined;
			const safeTool = sanitizeUsageKey(event.toolName);
			tryRecord("tools", safeTool, options.filePath);
			if (event.toolName === "read" && event.input && typeof event.input === "object") {
				const inputRec = event.input as Record<string, unknown>;
				const skill = extractSkillNameFromPath(inputRec.path) ?? extractSkillNameFromPath(inputRec.file_path);
				tryRecord("skills", skill, options.filePath);
			}
		} catch {
			// Passive telemetry must never interrupt tool execution.
		}
		return undefined;
	});
}
