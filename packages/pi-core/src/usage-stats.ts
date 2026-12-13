import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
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
const SKILL_PATH_RE = /(?:^|[/\\])skills[/\\]([a-zA-Z0-9._-]{1,64})[/\\]SKILL\.md$/i;
const LOCK_STALE_MS = 5_000;
const LOCK_ATTEMPTS = 80;

function emptySnapshot(): UsageStatsSnapshot {
	return { version: USAGE_STATS_VERSION, skills: {}, tools: {}, ui: {} };
}

export function usageStatsPath(agentDir: string = defaultAgentDirectory()): string {
	return join(agentDir, "drone", "usage-stats.json");
}

export function sanitizeUsageKey(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!SAFE_KEY_RE.test(trimmed) || trimmed.includes("..")) return undefined;
	return trimmed;
}

export function extractSkillNameFromPath(inputPath: unknown): string | undefined {
	if (typeof inputPath !== "string") return undefined;
	const match = SKILL_PATH_RE.exec(inputPath.trim());
	return match ? sanitizeUsageKey(match[1]) : undefined;
}

function assertNoSymlink(targetPath: string): void {
	try {
		if (lstatSync(targetPath).isSymbolicLink()) {
			throw new Error(`Refusing symlinked usage-stats path: ${targetPath}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
}

function normalizeBucket(raw: unknown, maxEntries: number): Record<string, UsageCounter> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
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
	if (entries.length > maxEntries) {
		entries.sort((a, b) => b[1].lastUsedAt.localeCompare(a[1].lastUsedAt) || b[1].count - a[1].count);
		entries.length = maxEntries;
	}
	return Object.fromEntries(entries);
}

export function readUsageStats(
	filePath: string = usageStatsPath(),
	maxEntries = USAGE_STATS_MAX_ENTRIES,
): UsageStatsSnapshot {
	assertNoSymlink(dirname(filePath));
	assertNoSymlink(filePath);
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
		return {
			version: USAGE_STATS_VERSION,
			skills: normalizeBucket(parsed.skills, maxEntries),
			tools: normalizeBucket(parsed.tools, maxEntries),
			ui: normalizeBucket(parsed.ui, maxEntries),
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptySnapshot();
		return emptySnapshot();
	}
}

function withFileLock<T>(lockPath: string, fn: () => T): T {
	for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			closeSync(fd);
			try {
				return fn();
			} finally {
				try {
					unlinkSync(lockPath);
				} catch {
					// Lock already removed.
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				if (Date.now() - lstatSync(lockPath).mtimeMs > LOCK_STALE_MS) unlinkSync(lockPath);
			} catch {
				// Contended lock cleanup; retry next iteration.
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
	const safeKey = sanitizeUsageKey(name);
	if (!safeKey) throw new Error(`Invalid usage stat key for ${category}.`);
	const filePath = options.filePath ?? usageStatsPath();
	const dir = dirname(filePath);
	const maxEntries = Math.max(1, options.maxEntries ?? USAGE_STATS_MAX_ENTRIES);
	assertNoSymlink(dir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertNoSymlink(dir);
	assertNoSymlink(filePath);

	return withFileLock(`${filePath}.lock`, () => {
		const snapshot = readUsageStats(filePath, maxEntries);
		const prev = snapshot[category][safeKey];
		snapshot[category][safeKey] = {
			count: (prev?.count ?? 0) + 1,
			lastUsedAt: (options.now ?? new Date()).toISOString(),
		};
		snapshot[category] = normalizeBucket(snapshot[category], maxEntries);
		const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		chmodSync(tmpPath, 0o600);
		renameSync(tmpPath, filePath);
		return snapshot;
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
		const safeTool = sanitizeUsageKey(event.toolName);
		tryRecord("tools", safeTool, options.filePath);
		if (event.toolName === "read" && event.input && typeof event.input === "object") {
			const inputRec = event.input as Record<string, unknown>;
			const skill = extractSkillNameFromPath(inputRec.path ?? inputRec.file_path);
			tryRecord("skills", skill, options.filePath);
		}
		return undefined;
	});
}
