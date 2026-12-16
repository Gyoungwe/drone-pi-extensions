/**
 * Library export (`"."`) for hosts such as Drone's "Knowledge & Memory" page. It reads and writes
 * the same files as `memory_save`, needs no Pi session and registers nothing; every change here is
 * made as the user, who may change every entry. Contract: README "Contract with Drone".
 */
import type { MemoryClaim, MemorySource, MemoryType } from "./memory/entries.js";
import type { MemoryLayer, MemoryLocation } from "./memory/locations.js";
import type { MemoryRevision } from "./memory/revisions.js";
import {
	type MemoryChange,
	type MemoryEntryView,
	type MemorySourceQuery,
	openMemoryLayer,
	USER_AUTHOR,
} from "./memory/store.js";

export type { MemoryAccess, MemoryIdentity } from "./memory/context.js";
export { MEMORY_CHANGED_TOPIC, MEMORY_CONTEXT_BRAND, MEMORY_CONTEXT_TOPIC } from "./memory/context.js";
export type { MemoryClaim, MemorySource, MemorySourceKind, MemoryType } from "./memory/entries.js";
export { MEMORY_SOURCE_KINDS, MEMORY_TYPES } from "./memory/entries.js";
export { containsCredential } from "./memory/guard.js";
export { importObservations, type ObservationRow } from "./memory/import.js";
export type { MemoryLayer, MemoryLocation } from "./memory/locations.js";
export { MEMORY_LOCK_FILE, type MemoryLockOptions, withMemoryDirLock } from "./memory/lock.js";
export {
	buildProposalResolutionKey,
	inferSuggestedLayer,
	inferSuggestedType,
	RESOLVED_PROPOSALS_FILE,
	type ResolvedProposalRecord,
} from "./memory/proposal-meta.js";
export type { MemoryRevision } from "./memory/revisions.js";
export {
	canModify,
	MAIN_SESSION_AUTHOR,
	type MemoryChange,
	type MemoryEntryView,
	type MemorySourceQuery,
	USER_AUTHOR,
} from "./memory/store.js";
export const TASK_STATUS_MESSAGE = "pi-core.task-status";
export type {
	AskAnswer,
	AskAnswerInput,
	AskHostResponse,
	AskOption,
	AskQuestion,
	AskQuestionSummary,
	AskQuestionType,
	AskRecommendation,
	AskRecommendationConfidence,
	AskRequestKind,
	AskRequestPayload,
	AskToolDetails,
} from "./tools/ask-user-contract.js";
export { ASK_RESPONSE_BRAND, ASK_TOPIC } from "./tools/ask-user-contract.js";
export type { StatusKind, StatusPhase, StatusToolDetails } from "./tools/status-contract.js";
export type { TodoItem, TodoStatus, WorkbenchMemory, WorkbenchSnapshot } from "./workbench.js";
export { TODO_REMINDER_CUSTOM_TYPE, WORKBENCH_ENTRY } from "./workbench.js";

export const MEMORY_LIBRARY_VERSION = 1 as const;

export interface MemoryList {
	v: 1;
	layer: MemoryLocation["layer"];
	dir: string;
	entries: MemoryEntryView[];
}

export interface MemoryHistory {
	v: 1;
	layer: MemoryLocation["layer"];
	revisions: MemoryRevision[];
}

export interface UserMemoryInput {
	type: MemoryType;
	name: string;
	description?: string;
	body: string;
	claim?: MemoryClaim;
	sources?: readonly MemorySource[];
	/** Edit this entry; without it a new entry is created and never replaces another one. */
	file?: string;
}

export function listMemories(location: MemoryLocation): MemoryList {
	const layer = openMemoryLayer(location);
	return { v: 1, layer: location.layer, dir: layer.dir, entries: layer.list() };
}

export function readMemory(
	location: MemoryLocation,
	file: string,
): { v: 1; layer: MemoryLocation["layer"]; entry: MemoryEntryView | null } {
	return { v: 1, layer: location.layer, entry: openMemoryLayer(location).read(file) };
}

export function saveMemoryAsUser(location: MemoryLocation, input: UserMemoryInput): MemoryChange {
	const name = input.name.trim();
	const body = input.body.trim();
	if (!name || !body) throw new Error("name and body are required");
	return openMemoryLayer(location).save(USER_AUTHOR, { ...input, name, body });
}

/** null when there is no such entry. */
export function forgetMemoryAsUser(location: MemoryLocation, file: string): MemoryChange | null {
	return openMemoryLayer(location).forget(USER_AUTHOR, file);
}

export function undoMemoryRevision(location: MemoryLocation, revisionId: number): MemoryChange {
	return openMemoryLayer(location).undo(USER_AUTHOR, revisionId);
}

/** Newest last; pass `file` for one entry's history. */
export function memoryHistory(location: MemoryLocation, file?: string): MemoryHistory {
	return { v: 1, layer: location.layer, revisions: openMemoryLayer(location).history(file) };
}

/** Reverse lookup: every memory entry in `location` linked to `query.ref` (and optional `query.kind`). */
export function findMemoriesBySource(
	location: MemoryLocation,
	query: MemorySourceQuery,
): { v: 1; layer: MemoryLayer; matches: MemoryEntryView[] } {
	return { v: 1, layer: location.layer, matches: openMemoryLayer(location).findBySource(query) };
}

export { copyProjectMemories, projectMemoryCount } from "./memory/migrate.js";
export {
	FASTBRAIN_DECIDE_TOPIC,
	FASTBRAIN_OUTCOME_TOPIC,
	listPendingMemoryProposals,
	listResolvedIdempotencyKeys,
	MEMORY_PROPOSAL_ENTRY,
	MEMORY_RESOLUTION_ENTRY,
	MEMORY_WRITE_GATE_QUESTION,
	type MemoryProposalResolutionEntry,
	type PendingMemoryProposal,
	type ResolveMemoryProposalInput,
	type ResolveMemoryProposalResult,
	resolveMemoryProposal,
} from "./memory/proposals.js";
export {
	DAILY_RETENTION_DAYS,
	emptyUsageSnapshot,
	extractSkillNameFromPath,
	isUsageCategory,
	mutateUsageStats,
	type RecordUsageOptions,
	readUsageStats,
	recordUsageStat,
	resetUsageStats,
	sanitizeUsageKey,
	USAGE_CATEGORIES,
	USAGE_STATS_MAX_ENTRIES,
	USAGE_STATS_VERSION,
	type UsageCategory,
	type UsageCounter,
	type UsageDailyBucket,
	type UsageStatsSnapshot,
	usageStatsPath,
	withUsageFileLock,
} from "./usage-stats.js";
