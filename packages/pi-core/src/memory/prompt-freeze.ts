import type { MemoryIdentity } from "./context.js";
import {
	type MemoryBulkPromptOptions,
	type MemoryTierMode,
	readableMemoryDir,
	renderMemoryBulkSnapshot,
} from "./prompt.js";

export interface MemoryPromptFreezeInput {
	readonly sessionId: string;
	readonly cwd: string;
	readonly globalDir: string | null;
	readonly identity: MemoryIdentity | null;
	readonly trusted: boolean;
	readonly options?: MemoryBulkPromptOptions;
}

interface FrozenSnapshot {
	readonly cacheKey: string;
	readonly text: string;
	readonly files: readonly string[];
	readonly tier: MemoryTierMode;
}

export interface MemoryPromptCache {
	resolve(input: MemoryPromptFreezeInput): string;
	reset(sessionId: string): void;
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

/**
 * Strict session-lifetime Prefix immutability cache (Pi 1.10 Prompt Cache safe).
 *
 * Once frozen at Turn 0, `resolve()` returns the exact byte-identical snapshot for the entire
 * session regardless of mid-session user or cross-session memory writes (which are delivered
 * via tail `turn-context` incremental diffs instead). Only refreshes on explicit `reset()` /
 * `clear()` (new session, `/compact`, branch switch) or trust/access/scope changes.
 */
export function createMemoryPromptCache(): MemoryPromptCache {
	const snapshots = new Map<string, FrozenSnapshot>();
	// The last tier per session outlives `clear`/`reset` (compaction) so a refresh never flaps index↔full.
	const tiers = new Map<string, MemoryTierMode>();
	const dropSession = (sessionId: string) => {
		snapshots.delete(sessionId);
	};
	return {
		resolve(input) {
			if (!input.trusted) {
				snapshots.delete(input.sessionId);
				return "";
			}
			const dirs = activeLayerDirs(input);
			const cacheKey = buildCacheKey(input, dirs);
			const cached = snapshots.get(input.sessionId);
			if (cached && cached.cacheKey === cacheKey) {
				return cached.text;
			}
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
				tier: rendered.tier,
			});
			return rendered.text;
		},
		reset: dropSession,
		clear: dropSession,
		clearAll() {
			snapshots.clear();
			tiers.clear();
		},
	};
}
