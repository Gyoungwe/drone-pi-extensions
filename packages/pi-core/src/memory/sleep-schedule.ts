/**
 * Circadian sleep-hygiene scheduling, fail-closed cosine similarity, primary-entry ranking,
 * merged-entry construction, and namespace-scoped vector clustering helpers (I627-M2).
 */

import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { type MemoryAccessStat, memoryAccessEntryKey } from "./access-stats.js";
import { mergeChronologyMany, parseChronologyEpoch } from "./chronology.js";
import { contentHash, type MemoryEntry, type MemoryFile, normalizeMemorySources } from "./entries.js";
import { atomicWrite } from "./files.js";
import type { MemoryLayer } from "./locations.js";
import { buildMemoryProposalData } from "./proposal-build.js";

export const SLEEP_HYGIENE_STATE_FILE = ".sleep-hygiene-state.json";
export const DEFAULT_SLEEP_WINDOW_HOUR = 3;
export const DEFAULT_CATCHUP_THRESHOLD_MS = 24 * 60 * 60 * 1000;
export const L2_NEAR_DUPLICATE_THRESHOLD = 0.95;
export const L3_GRAY_ZONE_MIN = 0.85;

export type SleepScheduleReason =
	| "scheduled-window"
	| "catch-up-overdue"
	| "forced"
	| "already-ran-today"
	| "not-due";

export interface SleepHygieneScheduleState {
	readonly v: 1;
	readonly lastRunAt: string | null;
	readonly nextScheduledAt: string;
	readonly lastRunDateKey: string | null;
}

export interface PrimaryRankCandidate {
	readonly file: string;
	readonly layer: MemoryLayer;
	readonly pinned?: boolean;
	readonly expiresAt?: string;
	readonly accessCount: number;
	readonly updatedAtEpoch: number;
}

export interface GrayZonePair {
	readonly primary: MemoryFile;
	readonly secondary: MemoryFile;
	readonly similarity: number;
}

export interface SleepMergeProposal {
	readonly id: string;
	readonly tier: "layer2" | "layer3";
	readonly layer: MemoryLayer;
	readonly primaryFile: string;
	readonly secondaryFiles: readonly string[];
	readonly minSimilarity: number;
	readonly maxSimilarity: number;
	readonly preservedSentAt?: string;
	readonly mergedEntry: MemoryEntry;
	readonly baselineHashes: Readonly<Record<string, string>>;
	readonly proposalData: Record<string, unknown>;
	readonly reason: string;
}

export function localDateKey(date: Date): string {
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, "0");
	const d = String(date.getDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

/** Next daily idle window (`windowHour:windowMinute` local time) strictly after `now`. */
export function computeNextScheduledAt(
	now: Date,
	windowHour = DEFAULT_SLEEP_WINDOW_HOUR,
	windowMinute = 0,
	options: { readonly afterLocalDate?: string } = {},
): string {
	const hour =
		Number.isInteger(windowHour) && windowHour >= 0 && windowHour <= 23
			? windowHour
			: DEFAULT_SLEEP_WINDOW_HOUR;
	const minute = Number.isInteger(windowMinute) && windowMinute >= 0 && windowMinute <= 59 ? windowMinute : 0;
	const next = new Date(now.getTime());
	next.setHours(hour, minute, 0, 0);
	if (
		next.getTime() <= now.getTime() ||
		(options.afterLocalDate && localDateKey(next) <= options.afterLocalDate)
	) {
		next.setDate(next.getDate() + 1);
		next.setHours(hour, minute, 0, 0);
	}
	return next.toISOString();
}

export function shouldRunSleepHygiene(
	state: SleepHygieneScheduleState | null,
	now = new Date(),
	options: { readonly catchUpAfterMs?: number; readonly force?: boolean } = {},
): { readonly due: boolean; readonly reason: SleepScheduleReason } {
	if (options.force) return { due: true, reason: "forced" };
	if (state?.lastRunDateKey === localDateKey(now)) return { due: false, reason: "already-ran-today" };
	const catchUpMs = options.catchUpAfterMs ?? DEFAULT_CATCHUP_THRESHOLD_MS;
	if (!state?.lastRunAt) return { due: true, reason: "catch-up-overdue" };
	const lastMs = Date.parse(state.lastRunAt);
	const nextMs = Date.parse(state.nextScheduledAt);
	if (Number.isFinite(nextMs)) {
		// Never fire early before `nextScheduledAt` (prevents 01:00 pre-window runs from drifting permanently).
		if (now.getTime() < nextMs) return { due: false, reason: "not-due" };
		const pastWindowMs = now.getTime() - nextMs;
		if (!Number.isFinite(lastMs) || (pastWindowMs >= 60 * 60 * 1000 && now.getTime() - lastMs >= catchUpMs)) {
			return { due: true, reason: "catch-up-overdue" };
		}
		return { due: true, reason: "scheduled-window" };
	}
	if (!Number.isFinite(lastMs) || now.getTime() - lastMs >= catchUpMs) {
		return { due: true, reason: "catch-up-overdue" };
	}
	return { due: false, reason: "not-due" };
}

export function readSleepHygieneState(statePath: string): SleepHygieneScheduleState | null {
	if (!existsSync(statePath)) return null;
	if (lstatSync(statePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(`Refusing symlinked sleep hygiene state file: ${statePath}`);
	}
	try {
		const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<SleepHygieneScheduleState>;
		if (raw?.v !== 1 || typeof raw.nextScheduledAt !== "string") return null;
		return {
			v: 1,
			lastRunAt: typeof raw.lastRunAt === "string" ? raw.lastRunAt : null,
			nextScheduledAt: raw.nextScheduledAt,
			lastRunDateKey: typeof raw.lastRunDateKey === "string" ? raw.lastRunDateKey : null,
		};
	} catch {
		return null;
	}
}

export function writeSleepHygieneState(statePath: string, state: SleepHygieneScheduleState): void {
	if (lstatSync(statePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(`Refusing symlinked sleep hygiene state file: ${statePath}`);
	}
	mkdirSync(dirname(statePath), { recursive: true });
	atomicWrite(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

/** Fail-closed Float32Array cosine similarity: returns `NaN` on mismatch, empty, zero norm, or NaN/Infinity. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
	if (a.length === 0 || a.length !== b.length) return Number.NaN;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i += 1) {
		const va = a[i];
		const vb = b[i];
		if (!Number.isFinite(va) || !Number.isFinite(vb)) return Number.NaN;
		dot += va * vb;
		normA += va * va;
		normB += vb * vb;
	}
	if (normA <= 0 || normB <= 0) return Number.NaN;
	return dot / Math.sqrt(normA * normB);
}

/** Priority: permanent (global/pinned, non-expiring) > project > higher accessCount > more recent > file. */
export function comparePrimaryCandidate(a: PrimaryRankCandidate, b: PrimaryRankCandidate): number {
	const aPermanent = (a.layer === "global" || a.pinned === true) && !a.expiresAt ? 1 : 0;
	const bPermanent = (b.layer === "global" || b.pinned === true) && !b.expiresAt ? 1 : 0;
	if (aPermanent !== bPermanent) return bPermanent - aPermanent;
	const aNonTemp = a.expiresAt ? 0 : 1;
	const bNonTemp = b.expiresAt ? 0 : 1;
	if (aNonTemp !== bNonTemp) return bNonTemp - aNonTemp;
	if (a.accessCount !== b.accessCount) return b.accessCount - a.accessCount;
	if (a.updatedAtEpoch !== b.updatedAtEpoch) return b.updatedAtEpoch - a.updatedAtEpoch;
	return a.file.localeCompare(b.file);
}

export function rankSleepCandidate(
	entry: MemoryFile,
	layer: MemoryLayer,
	stats: ReadonlyMap<string, MemoryAccessStat>,
	pinnedFiles?: ReadonlySet<string>,
): PrimaryRankCandidate {
	const stat = stats.get(memoryAccessEntryKey(layer, entry.file));
	const recency = parseChronologyEpoch(entry.savedAt) || parseChronologyEpoch(entry.sentAt) || 0;
	return {
		file: entry.file,
		layer,
		pinned: pinnedFiles?.has(entry.file) === true,
		expiresAt: entry.expiresAt,
		accessCount: stat?.accessCount ?? 0,
		updatedAtEpoch: Number.isFinite(recency) ? recency : 0,
	};
}

export function buildMergedSleepEntry(primary: MemoryFile, cluster: readonly MemoryFile[]): MemoryEntry {
	const seen = new Set(
		primary.body
			.split(/\r?\n/u)
			.map((l) => l.trim().toLowerCase())
			.filter(Boolean),
	);
	const extra: string[] = [];
	for (const item of cluster) {
		if (item.file === primary.file) continue;
		for (const line of item.body.split(/\r?\n/u)) {
			const key = line.trim().toLowerCase();
			if (!key || seen.has(key)) continue;
			seen.add(key);
			extra.push(line.trimEnd());
		}
	}
	const body = extra.length ? `${primary.body.trim()}\n${extra.join("\n")}` : primary.body.trim();
	const sources = normalizeMemorySources(cluster.flatMap((m) => m.sources ?? []));
	return {
		type: primary.type,
		name: primary.name,
		description: primary.description || primary.name,
		body,
		...(primary.author ? { author: primary.author } : {}),
		...(primary.edited ? { edited: primary.edited } : {}),
		claim: cluster.every((m) => m.claim === "fact") ? "fact" : "judgment",
		...(sources.length ? { sources } : {}),
		...(primary.host ? { host: primary.host } : {}),
		...mergeChronologyMany(cluster),
	};
}

export function makeSleepMergeProposal(
	tier: "layer2" | "layer3",
	layer: MemoryLayer,
	primary: MemoryFile,
	cluster: readonly MemoryFile[],
	minSimilarity: number,
	maxSimilarity: number,
	reason: string,
	projectPath?: string,
): SleepMergeProposal {
	const mergedEntry = buildMergedSleepEntry(primary, cluster);
	const secondaryFiles = cluster.filter((m) => m.file !== primary.file).map((m) => m.file);
	const baselineHashes = Object.fromEntries(cluster.map((m) => [m.file, contentHash(m.text)]));
	const id = `sleep_${sha256Hex(`${tier}\0${layer}\0${primary.file}\0${secondaryFiles.join(",")}`).slice(0, 16)}`;
	const proposalData = buildMemoryProposalData({
		title: mergedEntry.name,
		content: mergedEntry.body,
		basis: "user-stated",
		suggestedType: mergedEntry.type,
		suggestedLayer: layer,
		...(mergedEntry.host ? { host: mergedEntry.host } : {}),
		...(projectPath ? { sourceProjectCwd: resolve(projectPath) } : {}),
		traceId: id,
	});
	return {
		id,
		tier,
		layer,
		primaryFile: primary.file,
		secondaryFiles,
		minSimilarity,
		maxSimilarity,
		...(mergedEntry.sentAt ? { preservedSentAt: mergedEntry.sentAt } : {}),
		mergedEntry,
		baselineHashes,
		proposalData,
		reason,
	};
}

export const memoryNamespaceKey = (entry: MemoryFile) => `${entry.type}\0${entry.host?.toLowerCase() ?? ""}`;

export function clusterNearDuplicates(
	entries: readonly MemoryFile[],
	vectors: readonly Float32Array[],
): {
	clusters: { members: MemoryFile[]; minSim: number; maxSim: number }[];
	grayPairs: GrayZonePair[];
} {
	const parent = entries.map((_, i) => i);
	const find = (x: number): number => {
		let curr = x;
		while (parent[curr] !== curr) curr = parent[curr];
		parent[x] = curr;
		return curr;
	};
	const pairSims = new Map<string, number>();
	const grayCandidates: { i: number; j: number; sim: number }[] = [];

	for (let i = 0; i < entries.length; i += 1) {
		for (let j = i + 1; j < entries.length; j += 1) {
			if (memoryNamespaceKey(entries[i]) !== memoryNamespaceKey(entries[j])) continue;
			const sim = cosineSimilarity(vectors[i], vectors[j]);
			if (!Number.isFinite(sim)) continue;
			if (sim >= L2_NEAR_DUPLICATE_THRESHOLD) {
				const ra = find(i);
				const rb = find(j);
				if (ra !== rb) parent[rb] = ra;
				pairSims.set(`${i}:${j}`, sim);
			} else if (sim >= L3_GRAY_ZONE_MIN) {
				grayCandidates.push({ i, j, sim });
			}
		}
	}

	const groups = new Map<number, number[]>();
	for (let i = 0; i < entries.length; i += 1) {
		const root = find(i);
		groups.set(root, [...(groups.get(root) ?? []), i]);
	}
	const clusters: { members: MemoryFile[]; minSim: number; maxSim: number }[] = [];
	for (const idxs of groups.values()) {
		if (idxs.length < 2) continue;
		const sims = idxs.flatMap((a, ai) =>
			idxs.slice(ai + 1).flatMap((b) => {
				const s = pairSims.get(`${a}:${b}`);
				return s === undefined ? [] : [s];
			}),
		);
		clusters.push({
			members: idxs.map((idx) => entries[idx]),
			minSim: sims.length ? Math.min(...sims) : L2_NEAR_DUPLICATE_THRESHOLD,
			maxSim: sims.length ? Math.max(...sims) : L2_NEAR_DUPLICATE_THRESHOLD,
		});
	}
	const grayPairs = grayCandidates
		.filter(({ i, j }) => find(i) !== find(j))
		.map(({ i, j, sim }) => ({ primary: entries[i], secondary: entries[j], similarity: sim }));
	return { clusters, grayPairs };
}
