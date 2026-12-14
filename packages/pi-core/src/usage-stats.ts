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
} from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeJsonAtomicSync } from "@gyoungwe/node-runtime/fs-atomic";
import { defaultAgentDirectory } from "./settings.js";

export const USAGE_STATS_VERSION = 1 as const;
export const USAGE_STATS_MAX_ENTRIES = 500;
export const DAILY_RETENTION_DAYS = 375;

export const USAGE_CATEGORIES = ["skills", "mcp", "connectors", "plugins", "tools", "ui"] as const;
export type UsageCategory = (typeof USAGE_CATEGORIES)[number];

export interface UsageCounter {
	count: number;
	lastUsedAt: string;
}

export interface UsageDailyBucket {
	total: number;
	skills: number;
	mcp: number;
	connectors: number;
	plugins: number;
	tools: number;
	ui: number;
}

export type UsageStatsSnapshot = {
	version: 1;
	daily: Record<string, UsageDailyBucket>;
} & Record<UsageCategory, Record<string, UsageCounter>>;

export interface RecordUsageOptions {
	filePath?: string;
	now?: Date;
	maxEntries?: number;
}

const DAY_MS = 86_400_000;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_KEY_RE = /^[a-zA-Z0-9._:@-]{1,80}$/;
const SCOPED_PKG_KEY_RE = /^@[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:-]+$/;
const VALID_CATEGORIES = new Set<UsageCategory>(USAGE_CATEGORIES);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype", "."]);
const SKILL_PATH_RE = /(?:^|[/\\])skills[/\\]([a-zA-Z0-9._-]{1,64})[/\\]SKILL\.md$/i;
const LOCK_STALE_MS = 5_000;
const LOCK_ATTEMPTS = 80;
const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const NONBLOCK_FLAG = constants.O_NONBLOCK ?? 0;
const READ_SAFE_FLAGS = constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG;
const EXCL_WRITE = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG;

function emptyDailyBucket(): UsageDailyBucket {
	return { total: 0, skills: 0, mcp: 0, connectors: 0, plugins: 0, tools: 0, ui: 0 };
}

export function emptyUsageSnapshot(): UsageStatsSnapshot {
	return {
		version: USAGE_STATS_VERSION,
		skills: {},
		mcp: {},
		connectors: {},
		plugins: {},
		tools: {},
		ui: {},
		daily: {},
	};
}

function normalizeMaxEntries(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1
		? Math.floor(value)
		: USAGE_STATS_MAX_ENTRIES;
}

export function usageStatsPath(agentDir: string = defaultAgentDirectory()): string {
	return join(agentDir, "drone", "usage-stats.json");
}

export function isUsageCategory(raw: unknown): raw is UsageCategory {
	return typeof raw === "string" && VALID_CATEGORIES.has(raw as UsageCategory);
}

export function sanitizeUsageKey(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > 80 || trimmed.includes("..") || RESERVED_KEYS.has(trimmed)) {
		return undefined;
	}
	return SAFE_KEY_RE.test(trimmed) || SCOPED_PKG_KEY_RE.test(trimmed) ? trimmed : undefined;
}

export function extractSkillNameFromPath(inputPath: unknown): string | undefined {
	if (typeof inputPath !== "string") return undefined;
	const match = SKILL_PATH_RE.exec(inputPath.trim());
	return match ? sanitizeUsageKey(match[1]) : undefined;
}

function toUtcDateKey(date: Date = new Date()): string {
	return date.toISOString().slice(0, 10);
}

function shiftUtcDateKey(now: Date, deltaDays: number): string {
	const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	return new Date(base + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function isValidDateKey(raw: string): boolean {
	if (!DATE_KEY_RE.test(raw)) return false;
	const [y, m, d] = raw.split("-").map(Number);
	if (y === undefined || m === undefined || d === undefined) return false;
	const dt = new Date(Date.UTC(y, m - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const toNonNegInt = (raw: unknown): number =>
	typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;

function normalizeDaily(raw: unknown, now: Date = new Date()): Record<string, UsageDailyBucket> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const cutoff = shiftUtcDateKey(now, -(DAILY_RETENTION_DAYS - 1));
	const entries: Array<[string, UsageDailyBucket]> = [];
	for (const [dateKey, val] of Object.entries(raw as Record<string, unknown>)) {
		if (!isValidDateKey(dateKey) || dateKey < cutoff) continue;
		if (!val || typeof val !== "object" || Array.isArray(val)) continue;
		const rec = val as Record<string, unknown>;
		const bucket = emptyDailyBucket();
		for (const cat of USAGE_CATEGORIES) {
			bucket[cat] = toNonNegInt(rec[cat]);
			bucket.total += bucket[cat];
		}
		if (bucket.total > 0) entries.push([dateKey, bucket]);
	}
	entries.sort((a, b) => a[0].localeCompare(b[0]));
	return Object.fromEntries(entries);
}

function incrementDailyBucket(
	daily: Record<string, UsageDailyBucket>,
	category: UsageCategory,
	now: Date,
): Record<string, UsageDailyBucket> {
	const next = normalizeDaily(daily, now);
	const key = toUtcDateKey(now);
	const existing = Object.hasOwn(next, key) ? next[key] : undefined;
	const bucket: UsageDailyBucket = existing ? { ...existing } : emptyDailyBucket();
	bucket[category] += 1;
	bucket.total += 1;
	next[key] = bucket;
	return next;
}

function resetDailyCategory(daily: Record<string, UsageDailyBucket>, category: UsageCategory): void {
	for (const [key, bucket] of Object.entries(daily)) {
		bucket[category] = 0;
		bucket.total = USAGE_CATEGORIES.reduce((sum, cat) => sum + bucket[cat], 0);
		if (bucket.total <= 0) delete daily[key];
	}
}

function assertNoSymlink(targetPath: string, expected?: "file" | "dir"): void {
	try {
		const st = lstatSync(targetPath);
		if (st.isSymbolicLink()) throw new Error(`Refusing symlinked usage-stats path: ${targetPath}`);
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
	for (let cur = dirname(dir); cur !== root && dirname(cur) !== root; ) {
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
		const count = toNonNegInt(rec.count);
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
	now: Date = new Date(),
): UsageStatsSnapshot {
	assertSafeTargetPath(filePath);
	let fd: number;
	try {
		fd = openSync(filePath, READ_SAFE_FLAGS);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return emptyUsageSnapshot();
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
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyUsageSnapshot();
		const rec = parsed as Record<string, unknown>;
		const cap = normalizeMaxEntries(maxEntries);
		return {
			version: USAGE_STATS_VERSION,
			skills: normalizeBucket(rec.skills, cap),
			mcp: normalizeBucket(rec.mcp, cap),
			connectors: normalizeBucket(rec.connectors, cap),
			plugins: normalizeBucket(rec.plugins, cap),
			tools: normalizeBucket(rec.tools, cap),
			ui: normalizeBucket(rec.ui, cap),
			daily: normalizeDaily(rec.daily, now),
		};
	} catch {
		return emptyUsageSnapshot();
	}
}

export function withUsageFileLock<T>(lockPath: string, fn: () => T): T {
	for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
		try {
			const fd = openSync(lockPath, EXCL_WRITE, 0o600);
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
			if (st?.isSymbolicLink()) throw new Error(`Refusing symlinked usage-stats lock: ${lockPath}`);
			if (st && !st.isFile()) throw new Error(`Expected regular file for usage-stats lock: ${lockPath}`);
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

export function mutateUsageStats(
	filePath: string,
	maxEntries: number,
	now: Date,
	mutator: (snapshot: UsageStatsSnapshot) => void,
): UsageStatsSnapshot {
	assertSafeTargetPath(filePath);
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	assertSafeTargetPath(filePath);
	return withUsageFileLock(`${filePath}.lock`, () => {
		assertSafeTargetPath(filePath);
		const snapshot = readUsageStats(filePath, maxEntries, now);
		mutator(snapshot);
		assertSafeTargetPath(filePath);
		writeJsonAtomicSync(filePath, snapshot, {
			mode: 0o600,
			exactMode: process.platform !== "win32",
			flag: "wx",
		});
		return snapshot;
	});
}

export function recordUsageStat(
	category: UsageCategory,
	name: string,
	options: RecordUsageOptions = {},
): UsageStatsSnapshot {
	if (!isUsageCategory(category)) throw new Error(`Invalid usage stat category: ${String(category)}.`);
	const safeKey = sanitizeUsageKey(name);
	if (!safeKey) throw new Error(`Invalid usage stat key for ${category}.`);
	const filePath = options.filePath ?? usageStatsPath();
	const maxEntries = normalizeMaxEntries(options.maxEntries);
	const now = options.now ?? new Date();
	return mutateUsageStats(filePath, maxEntries, now, (snapshot) => {
		const bucket = snapshot[category];
		const prev = Object.hasOwn(bucket, safeKey) ? bucket[safeKey] : undefined;
		bucket[safeKey] = { count: (prev?.count ?? 0) + 1, lastUsedAt: now.toISOString() };
		snapshot[category] = normalizeBucket(bucket, maxEntries);
		snapshot.daily = incrementDailyBucket(snapshot.daily, category, now);
	});
}

export function resetUsageStats(
	category: UsageCategory | "all" = "all",
	options: RecordUsageOptions = {},
): UsageStatsSnapshot {
	if (category !== "all" && !isUsageCategory(category)) {
		throw new Error(`Invalid usage stat category: ${String(category)}.`);
	}
	const filePath = options.filePath ?? usageStatsPath();
	const maxEntries = normalizeMaxEntries(options.maxEntries);
	const now = options.now ?? new Date();
	return mutateUsageStats(filePath, maxEntries, now, (snapshot) => {
		if (category === "all") Object.assign(snapshot, emptyUsageSnapshot());
		else {
			snapshot[category] = {};
			resetDailyCategory(snapshot.daily, category);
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
