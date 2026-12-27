/**
 * Three-tier circadian sleep memory hygiene (I627-M2):
 * - Layer 1 (0-token pure rules): fold 100% exact duplicates (preserving earliest `sentAt`) and
 *   archive explicitly expired temporary memories (never touching permanent memories).
 * - Layer 2 (0-token pure vector clustering, cosine >= 0.95): build non-destructive merge/archive
 *   proposal cards for user confirmation (zero silent mutation).
 * - Layer 3 (default OFF, gray zone 0.85–0.95): opt-in only when explicitly enabled + reviewer injected.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	defaultAccessStatsDbPath,
	getAccessStatsMap,
	type MemoryAccessStat,
	memoryAccessEntryKey,
} from "./access-stats.js";
import { isExpiredMemory } from "./chronology.js";
import { isActiveEntry, listMemoryDir, type MemoryFile } from "./entries.js";
import type { MemoryExtractionStatus } from "./extraction-state.js";
import type { MemoryLocation } from "./locations.js";
import { isUserProtected, readRevisions } from "./revisions.js";
import type { MemoryPolicyMode } from "./risk-router.js";
import {
	buildSleepActivitySummary,
	type ConsolidationConflict,
	runSemanticAndRoute,
	type SleepAutoAppliedRecord,
	type SleepSemanticConsolidatorFn,
} from "./sleep-consolidate.js";
import type { MergeVectorWriter } from "./sleep-merge.js";
import {
	buildMergedSleepEntry,
	clusterNearDuplicates,
	comparePrimaryCandidate,
	computeNextScheduledAt,
	DEFAULT_SLEEP_WINDOW_HOUR,
	type GrayZonePair,
	localDateKey,
	makeSleepMergeProposal,
	memoryNamespaceKey,
	rankSleepCandidate,
	readSleepHygieneState,
	SLEEP_HYGIENE_STATE_FILE,
	type SleepHygieneScheduleState,
	type SleepMergeProposal,
	type SleepScheduleReason,
	shouldRunSleepHygiene,
	writeSleepHygieneState,
} from "./sleep-schedule.js";
import { MAIN_SESSION_AUTHOR, openMemoryLayer, USER_AUTHOR } from "./store.js";

export {
	comparePrimaryCandidate,
	computeNextScheduledAt,
	cosineSimilarity,
	DEFAULT_CATCHUP_THRESHOLD_MS,
	DEFAULT_SLEEP_WINDOW_HOUR,
	type GrayZonePair,
	L2_NEAR_DUPLICATE_THRESHOLD,
	L3_GRAY_ZONE_MIN,
	type PrimaryRankCandidate,
	readSleepHygieneState,
	SLEEP_HYGIENE_STATE_FILE,
	type SleepHygieneScheduleState,
	type SleepMergeProposal,
	type SleepScheduleReason,
	shouldRunSleepHygiene,
	writeSleepHygieneState,
} from "./sleep-schedule.js";

export interface EmbeddingBatchResult {
	readonly vectors: readonly Float32Array[];
	readonly fingerprint: string;
	readonly dimension: number;
}

export type SleepEmbedTextsFn = (
	texts: readonly string[],
	options: { readonly role: "passage" },
) => Promise<EmbeddingBatchResult>;

export type SleepGrayZoneReviewerFn = (
	pairs: readonly GrayZonePair[],
) => Promise<
	readonly { readonly primaryFile: string; readonly secondaryFile: string; readonly reason: string }[]
>;

export interface RunSleepHygieneOptions {
	readonly location: MemoryLocation;
	readonly now?: Date;
	readonly force?: boolean;
	readonly windowHour?: number;
	readonly catchUpAfterMs?: number;
	readonly statePath?: string;
	readonly accessStatsDbPath?: string;
	readonly pinnedFiles?: ReadonlySet<string>;
	readonly embedTexts?: SleepEmbedTextsFn;
	readonly enableL3GrayZone?: boolean;
	readonly reviewGrayZone?: SleepGrayZoneReviewerFn;
	/** Reply-Only semantic consolidator (zero tool access; strict JSON plan validated before apply). */
	readonly consolidateSemantic?: SleepSemanticConsolidatorFn;
	readonly policyMode?: MemoryPolicyMode;
	/** Auto-apply L1/L2 merge proposals via PM-508 (default true when `consolidateSemantic` is set). */
	readonly autoApply?: boolean;
	readonly vectorWriter?: MergeVectorWriter;
}

export interface SleepHygieneReport {
	readonly ran: boolean;
	readonly scheduleReason: SleepScheduleReason;
	readonly state: SleepHygieneScheduleState;
	readonly undoGroupId?: string;
	readonly layer1: {
		readonly exactDuplicatesFolded: number;
		readonly expiredArchived: readonly string[];
		readonly foldedGroups: readonly {
			readonly primaryFile: string;
			readonly removedFiles: readonly string[];
			readonly preservedSentAt?: string;
		}[];
	};
	readonly layer2: {
		readonly embedCalled: boolean;
		readonly status: MemoryExtractionStatus;
		readonly proposals: readonly SleepMergeProposal[];
		readonly error?: string;
	};
	readonly layer3: { readonly enabled: boolean; readonly proposals: readonly SleepMergeProposal[] };
	readonly autoApplied?: readonly SleepAutoAppliedRecord[];
	readonly conflicts?: readonly ConsolidationConflict[];
	readonly activitySummary?: string;
}

const normExact = (text: string) => text.replaceAll(/\r\n?/gu, "\n").trim();

function runLayer1(
	location: MemoryLocation,
	nowMs: number,
	stats: ReadonlyMap<string, MemoryAccessStat>,
	pinnedFiles?: ReadonlySet<string>,
	undoGroupId?: string,
) {
	const store = openMemoryLayer(location);
	const expiredArchived: string[] = [];
	for (const entry of listMemoryDir(store.dir).filter(isActiveEntry)) {
		if (
			entry.locked !== true &&
			isExpiredMemory(entry, nowMs) &&
			store.forget(USER_AUTHOR, entry.file, { reason: "expired", undoGroupId })
		) {
			expiredArchived.push(entry.file);
		}
	}
	const buckets = new Map<string, MemoryFile[]>();
	for (const entry of listMemoryDir(store.dir).filter(isActiveEntry)) {
		if (entry.locked === true) continue;
		const key = `${memoryNamespaceKey(entry)}\0${normExact(entry.name)}\0${normExact(entry.body)}`;
		buckets.set(key, [...(buckets.get(key) ?? []), entry]);
	}
	const rows = readRevisions(store.dir);
	const isProtected = (m: MemoryFile) =>
		m.edited === "user" || m.author === USER_AUTHOR || isUserProtected(store.dir, m.file, m.text, rows);
	let exactDuplicatesFolded = 0;
	const foldedGroups: { primaryFile: string; removedFiles: string[]; preservedSentAt?: string }[] = [];
	for (const group of buckets.values()) {
		if (group.length < 2) continue;
		const sorted = group
			.slice()
			.sort((a, b) =>
				comparePrimaryCandidate(
					rankSleepCandidate(a, location.layer, stats, pinnedFiles),
					rankSleepCandidate(b, location.layer, stats, pinnedFiles),
				),
			);
		const primary = sorted[0];
		const merged = buildMergedSleepEntry(primary, sorted);
		const saveActor = sorted.some(isProtected) ? USER_AUTHOR : (primary.author ?? MAIN_SESSION_AUTHOR);
		store.save(saveActor, {
			file: primary.file,
			...merged,
			...(merged.completedAt ? { completionConfirmed: true } : {}),
		});
		const removedFiles: string[] = [];
		for (const dup of sorted.slice(1)) {
			const forgetActor = isProtected(dup) ? USER_AUTHOR : (dup.author ?? MAIN_SESSION_AUTHOR);
			if (
				store.forget(forgetActor, dup.file, { reason: "consolidated", replacedBy: primary.file, undoGroupId })
			) {
				removedFiles.push(dup.file);
				exactDuplicatesFolded += 1;
			}
		}
		if (removedFiles.length > 0) {
			foldedGroups.push({ primaryFile: primary.file, removedFiles, preservedSentAt: merged.sentAt });
		}
	}
	return { exactDuplicatesFolded, expiredArchived, foldedGroups };
}

async function buildLayer3Proposals(
	entries: readonly MemoryFile[],
	grayPairs: readonly GrayZonePair[],
	options: RunSleepHygieneOptions,
): Promise<SleepMergeProposal[]> {
	if (options.enableL3GrayZone !== true || !options.reviewGrayZone || grayPairs.length === 0) return [];
	const reviewed = await options.reviewGrayZone(grayPairs);
	const byFile = new Map(entries.map((e) => [e.file, e]));
	const seenPairs = new Set<string>();
	const out: SleepMergeProposal[] = [];
	for (const item of reviewed) {
		const primary = byFile.get(item.primaryFile);
		const secondary = byFile.get(item.secondaryFile);
		if (!primary || !secondary || primary.file === secondary.file) continue;
		const pair = grayPairs.find(
			(p) =>
				(p.primary.file === primary.file && p.secondary.file === secondary.file) ||
				(p.primary.file === secondary.file && p.secondary.file === primary.file),
		);
		if (!pair) continue;
		const dedupKey = [primary.file, secondary.file].sort().join("\0");
		if (seenPairs.has(dedupKey)) continue;
		seenPairs.add(dedupKey);
		try {
			out.push(
				makeSleepMergeProposal(
					"layer3",
					options.location.layer,
					primary,
					[primary, secondary],
					pair.similarity,
					pair.similarity,
					item.reason,
					options.location.projectPath,
				),
			);
		} catch {
			// Skip individual incompatible pair without dropping sibling proposals.
		}
	}
	return out;
}

function isValidEmbeddingBatch(batch: EmbeddingBatchResult, expectedCount: number): boolean {
	if (!Number.isInteger(batch.dimension) || batch.dimension <= 0) return false;
	if (batch.vectors.length !== expectedCount) return false;
	for (const vec of batch.vectors) {
		if (!(vec instanceof Float32Array) || vec.length !== batch.dimension) return false;
		for (let i = 0; i < vec.length; i += 1) {
			if (!Number.isFinite(vec[i])) return false;
		}
	}
	return true;
}

async function runLayer2And3(
	entries: readonly MemoryFile[],
	options: RunSleepHygieneOptions,
	stats: ReadonlyMap<string, MemoryAccessStat>,
): Promise<{ layer2: SleepHygieneReport["layer2"]; layer3: SleepHygieneReport["layer3"] }> {
	const l3Enabled = options.enableL3GrayZone === true;
	const empty = (embedCalled: boolean, status: MemoryExtractionStatus, error?: string) => ({
		layer2: { embedCalled, status, proposals: [] as SleepMergeProposal[], ...(error ? { error } : {}) },
		layer3: { enabled: l3Enabled, proposals: [] as SleepMergeProposal[] },
	});
	if (entries.length < 2) return empty(false, "nothing-to-keep");
	if (!options.embedTexts) return empty(false, "skipped-unavailable");
	let batch: EmbeddingBatchResult;
	try {
		batch = await options.embedTexts(
			entries.map((e) => `${e.name}\n${e.body}`),
			{ role: "passage" },
		);
	} catch (error) {
		return empty(true, "skipped-unavailable", error instanceof Error ? error.message : String(error));
	}
	if (!isValidEmbeddingBatch(batch, entries.length)) {
		return empty(true, "skipped-unavailable", "embedding-batch-mismatch");
	}
	const { clusters, grayPairs } = clusterNearDuplicates(entries, batch.vectors);
	const l2Proposals: SleepMergeProposal[] = [];
	for (const cluster of clusters) {
		const ranked = cluster.members
			.slice()
			.sort((a, b) =>
				comparePrimaryCandidate(
					rankSleepCandidate(a, options.location.layer, stats, options.pinnedFiles),
					rankSleepCandidate(b, options.location.layer, stats, options.pinnedFiles),
				),
			);
		try {
			l2Proposals.push(
				makeSleepMergeProposal(
					"layer2",
					options.location.layer,
					ranked[0],
					ranked,
					cluster.minSim,
					cluster.maxSim,
					`Near-duplicate cluster (cosine >= ${cluster.minSim.toFixed(3)}); keep ${ranked[0].file} and merge ${ranked.length - 1} item(s).`,
					options.location.projectPath,
				),
			);
		} catch {
			// Skip incompatible/oversized cluster without truncating body or poisoning sibling clusters.
		}
	}
	const l3Proposals = await buildLayer3Proposals(entries, grayPairs, options).catch(() => []);
	return {
		layer2: {
			embedCalled: true,
			status: l2Proposals.length > 0 ? "extracted" : "nothing-to-keep",
			proposals: l2Proposals,
		},
		layer3: { enabled: l3Enabled, proposals: l3Proposals },
	};
}

/** Run circadian 3-layer sleep hygiene (Layer 1 deterministic, Layer 2 vector proposals, Layer 3 opt-in). */
export async function runSleepHygiene(options: RunSleepHygieneOptions): Promise<SleepHygieneReport> {
	const now = options.now ?? new Date();
	const store = openMemoryLayer(options.location);
	const statePath = options.statePath ?? join(store.dir, SLEEP_HYGIENE_STATE_FILE);
	const prevState = readSleepHygieneState(statePath);
	const check = shouldRunSleepHygiene(prevState, now, {
		catchUpAfterMs: options.catchUpAfterMs,
		force: options.force,
	});
	if (!check.due && prevState) {
		return {
			ran: false,
			scheduleReason: check.reason,
			state: prevState,
			layer1: { exactDuplicatesFolded: 0, expiredArchived: [], foldedGroups: [] },
			layer2: { embedCalled: false, status: "nothing-to-keep", proposals: [] },
			layer3: { enabled: options.enableL3GrayZone === true, proposals: [] },
		};
	}
	const dbPath = options.accessStatsDbPath ?? defaultAccessStatsDbPath(store.dir);
	const initial = listMemoryDir(store.dir).filter(isActiveEntry);
	const stats = getAccessStatsMap(
		dbPath,
		initial.map((e) => memoryAccessEntryKey(options.location.layer, e.file)),
	);
	const undoGroupId = `ug_sleep_${randomUUID().slice(0, 12)}`;
	const layer1 = runLayer1(options.location, now.getTime(), stats, options.pinnedFiles, undoGroupId);
	const postL1 = listMemoryDir(store.dir).filter(isActiveEntry);
	const { layer2, layer3 } = await runLayer2And3(postL1, options, stats);
	const routed = await runSemanticAndRoute({
		postL1,
		proposals: layer2.proposals,
		location: options.location,
		consolidateSemantic: options.consolidateSemantic,
		autoApply: options.autoApply,
		policyMode: options.policyMode,
		undoGroupId,
		vectorWriter: options.vectorWriter,
	});
	const dateKey = localDateKey(now);
	const state: SleepHygieneScheduleState = {
		v: 1,
		lastRunAt: now.toISOString(),
		nextScheduledAt: computeNextScheduledAt(now, options.windowHour ?? DEFAULT_SLEEP_WINDOW_HOUR, 0, {
			afterLocalDate: dateKey,
		}),
		lastRunDateKey: dateKey,
	};
	writeSleepHygieneState(statePath, state);
	const activitySummary = buildSleepActivitySummary(
		layer1,
		routed?.autoApplied ?? [],
		routed?.conflicts ?? [],
	);
	return {
		ran: true,
		scheduleReason: check.reason,
		state,
		undoGroupId,
		layer1,
		layer2,
		layer3,
		...(routed ? { autoApplied: routed.autoApplied, conflicts: routed.conflicts } : {}),
		...(activitySummary ? { activitySummary } : {}),
	};
}
