import { existsSync } from "node:fs";
import type { MemoryIdentity } from "./context.js";
import { contentHash, listMemoryDir } from "./entries.js";
import {
	type MemoryBulkPromptOptions,
	type MemoryTierMode,
	readableMemoryDir,
	renderMemoryBulkSnapshot,
} from "./prompt.js";
import { latestUserRevisionId } from "./revisions.js";

export interface MemoryPromptFreezeInput {
	readonly sessionId: string;
	readonly cwd: string;
	readonly globalDir: string | null;
	readonly identity: MemoryIdentity | null;
	readonly trusted: boolean;
	readonly options?: MemoryBulkPromptOptions;
}

interface LayerWatermark {
	readonly dir: string;
	readonly userRevisionId: number;
	readonly userEditedDigest: string;
}

interface FrozenSnapshot {
	readonly cacheKey: string;
	readonly text: string;
	readonly files: readonly string[];
	readonly watermarks: readonly LayerWatermark[];
	readonly tier: MemoryTierMode;
}

export interface MemoryPromptCache {
	resolve(input: MemoryPromptFreezeInput): string;
	clear(sessionId: string): void;
	clearAll(): void;
}

function activeLayerDirs(input: MemoryPromptFreezeInput): string[] {
	const access = input.identity?.access ?? {};
	const dirs: string[] = [];
	if (access.project !== "off") {
		dirs.push(readableMemoryDir({ layer: "project", projectPath: input.cwd }));
	}
	if (access.global !== "off") {
		dirs.push(readableMemoryDir({ layer: "global", globalDir: input.globalDir }));
	}
	return dirs;
}

function buildCacheKey(input: MemoryPromptFreezeInput, dirs: readonly string[]): string {
	const access = input.identity?.access ?? {};
	return JSON.stringify([
		input.cwd,
		input.globalDir ?? "",
		dirs,
		input.identity?.author ?? null,
		access.project ?? "readwrite",
		access.global ?? "readwrite",
		input.trusted,
		input.options?.maxChars ?? null,
		input.options?.tier?.highWater ?? null,
		input.options?.tier?.lowWater ?? null,
	]);
}

function userEditedFingerprint(dir: string): string {
	return listMemoryDir(dir)
		.filter((entry) => entry.edited === "user")
		.map((entry) => `${entry.file}:${contentHash(entry.text)}`)
		.join("\n");
}

function captureWatermarks(dirs: readonly string[]): LayerWatermark[] {
	return dirs.map((dir) => ({
		dir,
		userRevisionId: latestUserRevisionId(dir),
		userEditedDigest: userEditedFingerprint(dir),
	}));
}

function isStale(cached: FrozenSnapshot, cacheKey: string): boolean {
	if (cached.cacheKey !== cacheKey) return true;
	for (const file of cached.files) {
		if (!existsSync(file)) return true;
	}
	for (const { dir, userRevisionId, userEditedDigest } of cached.watermarks) {
		if (latestUserRevisionId(dir) > userRevisionId) return true;
		if (userEditedFingerprint(dir) !== userEditedDigest) return true;
	}
	return false;
}

/**
 * Pi 1.10-aware per-session prompt snapshot cache.
 *
 * Keeps the injected `<pi-core>` memory block byte-identical across turns so cross-session
 * non-user writes do not emit mid-conversation system patches or bust prompt-prefix caches.
 * Refreshes immediately when trust/access changes, a user revision lands (`actor === "user"`),
 * an injected file is deleted, or the session compacts/switches/branches.
 */
export function createMemoryPromptCache(): MemoryPromptCache {
	const snapshots = new Map<string, FrozenSnapshot>();
	// The last tier per session outlives `clear` (compaction) so a refresh never flaps index↔full.
	const tiers = new Map<string, MemoryTierMode>();
	return {
		resolve(input) {
			if (!input.trusted) {
				snapshots.delete(input.sessionId);
				return "";
			}
			const dirs = activeLayerDirs(input);
			const cacheKey = buildCacheKey(input, dirs);
			const cached = snapshots.get(input.sessionId);
			if (cached && !isStale(cached, cacheKey)) {
				return cached.text;
			}
			const watermarks = captureWatermarks(dirs);
			const previous = cached?.tier ?? tiers.get(input.sessionId);
			const rendered = renderMemoryBulkSnapshot(input.cwd, input.globalDir, input.identity, {
				...input.options,
				tier: { ...input.options?.tier, ...(previous ? { previous } : {}) },
			});
			tiers.set(input.sessionId, rendered.tier);
			snapshots.set(input.sessionId, {
				cacheKey,
				text: rendered.text,
				files: rendered.files,
				watermarks,
				tier: rendered.tier,
			});
			return rendered.text;
		},
		clear(sessionId) {
			snapshots.delete(sessionId);
		},
		clearAll() {
			snapshots.clear();
			tiers.clear();
		},
	};
}
