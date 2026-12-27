/**
 * Library export (`"."`) for hosts such as Drone's "Knowledge & Memory" page. It reads and writes
 * the same files as `memory_save`, needs no Pi session and registers nothing; every change here is
 * made as the user, who may change every entry. Contract: README "Contract with Drone".
 */
import type { MemoryChronology } from "./memory/chronology.js";
import type { MemoryClaim, MemoryOrigin, MemorySource, MemoryType } from "./memory/entries.js";
import { listMemorySummaryPage, type MemorySummaryPage, type MemorySummaryQuery } from "./memory/list.js";
import type { MemoryLayer, MemoryLocation } from "./memory/locations.js";
import type { MemoryRevision } from "./memory/revisions.js";
import {
	type ForgetOptions,
	type MemoryChange,
	type MemoryEntryView,
	type MemorySourceQuery,
	openMemoryLayer,
	USER_AUTHOR,
} from "./memory/store.js";

export {
	type AppendArchiveInput,
	ARCHIVE_FILE,
	ARCHIVE_REASONS,
	type ArchiveReason,
	appendArchiveEntry,
	type ListArchiveOptions,
	listArchiveEntries,
	type MemoryArchiveEntry,
	MemoryArchiveError,
	type MemoryArchiveErrorCode,
	type RestoreArchiveGroupResult,
	type RestoreArchiveResult,
	restoreArchiveEntry,
	restoreArchiveGroup,
} from "./memory/archive.js";
export type { MemoryAccess, MemoryIdentity } from "./memory/context.js";
export { MEMORY_CHANGED_TOPIC, MEMORY_CONTEXT_BRAND, MEMORY_CONTEXT_TOPIC } from "./memory/context.js";
export {
	CORE_PROFILE_FILE,
	CORE_PROFILE_MAX_GLOBAL,
	CORE_PROFILE_MAX_ITEM_CHARS,
	CORE_PROFILE_MAX_MERGED,
	CORE_PROFILE_MAX_PROJECT,
	CORE_PROFILE_MAX_TOKENS,
	type CoreProfileDocument,
	CoreProfileError,
	type CoreProfileErrorCode,
	type CoreProfileItem,
	type DemoteCoreProfileOptions,
	type DemotedCoreItem,
	demoteCoreProfileItem,
	estimateProfileTokens,
	formatCoreProfileLine,
	maxItemsForLocation,
	mergeCoreProfiles,
	parseCoreProfile,
	readCoreProfile,
	readCoreProfileFromDir,
	removeCoreProfileItem,
	serializeCoreProfile,
	toggleCoreProfileLock,
	type UpsertCoreProfileInput,
	type UpsertCoreProfileOptions,
	type UpsertCoreProfileResult,
	upsertCoreProfile,
} from "./memory/core-profile.js";
export type {
	MemoryClaim,
	MemoryOrigin,
	MemorySource,
	MemorySourceKind,
	MemoryType,
} from "./memory/entries.js";
export {
	isMemoryOrigin,
	isValidMemoryHost,
	MEMORY_ORIGINS,
	MEMORY_SOURCE_KINDS,
	MEMORY_TYPES,
} from "./memory/entries.js";
export {
	GROOM_ACTIONS,
	type GroomAction,
	type GroomApplyResult,
	type GroomErrorCode,
	type GroomPreview,
	type GroomResult,
	type GroomSuggestion,
	groomApply,
	groomPreview,
	MemoryGroomError,
} from "./memory/groom.js";
export {
	assertSafeMemoryWrite,
	containsCredential,
	type MemoryWriteValidationFields,
	type MemoryWriteValidationResult,
	validateMemoryWrite,
} from "./memory/guard.js";
export { importObservations, type ObservationRow } from "./memory/import.js";
export {
	JOURNAL_RECONCILED_TOPIC,
	type JournalJobRow,
	journalProjectId,
	type ReconcileInput,
	type ReconcileResult,
	readJobJournal,
	reconcileOfflineJobs,
} from "./memory/journal.js";
export {
	DEFAULT_LIST_LIMIT,
	MAX_LIST_LIMIT,
	type MemorySummary,
	type MemorySummaryPage,
} from "./memory/list.js";
export type { MemoryLayer, MemoryLocation } from "./memory/locations.js";
export { MEMORY_LOCK_FILE, type MemoryLockOptions, withMemoryDirLock } from "./memory/lock.js";
export { GROOM_PREVIEW_TOPIC, GROOM_SUGGESTED_TOPIC } from "./memory/maintenance.js";
export {
	MEMORY_ACTIVITY_TOPIC,
	MEMORY_CONFLICT_TOPIC,
	type MemoryAutoActivityEvent,
	type MemoryConflictEvent,
	type MemoryConflictLayer,
	overlapsLockedRuleText,
} from "./memory/observation-apply.js";
export { buildMemoryProposalData, type MemoryProposalDraftInput } from "./memory/proposal-build.js";
export {
	buildProposalResolutionKey,
	inferSuggestedLayer,
	inferSuggestedType,
	RESOLVED_PROPOSALS_FILE,
	type ResolvedProposalRecord,
} from "./memory/proposal-meta.js";
export type { MemoryRevision } from "./memory/revisions.js";
export {
	AUTO_MERGE_MIN_SIMILARITY,
	BULK_ARCHIVE_CONFIRM_THRESHOLD,
	classifyMemoryMutationRisk,
	type MemoryMutationKind,
	type MemoryPolicyMode,
	type MemoryRiskDecision,
	type MemoryRiskInput,
	type MemoryRiskReason,
	type MemoryRiskTier,
	type RiskTargetEntry,
} from "./memory/risk-router.js";
export {
	canModify,
	type ForgetOptions,
	MAIN_SESSION_AUTHOR,
	type MemoryChange,
	type MemoryEntryView,
	type MemorySourceQuery,
	supersedeMemoryEntry,
	toggleMemoryLock,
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

export interface UserMemoryInput extends MemoryChronology {
	type: MemoryType;
	name: string;
	description?: string;
	body: string;
	claim?: MemoryClaim;
	sources?: readonly MemorySource[];
	/** Edit this entry; without it a new entry is created and never replaces another one. */
	file?: string;
	/** `reference` only: SSH host alias; `""` clears it, omitted keeps an edited entry's host. */
	host?: string;
	origin?: MemoryOrigin;
	undoGroupId?: string;
	supersedesId?: string;
	locked?: boolean;
	/** Set true only when completion is explicitly confirmed. */
	completionConfirmed?: boolean;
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

/** Paged, body-free summaries of the active entries of one layer (same order as the prompt). */
export function listMemorySummaries(
	location: MemoryLocation,
	query: Omit<MemorySummaryQuery, "visible"> = {},
): { v: 1; layer: MemoryLayer } & MemorySummaryPage {
	const layer = openMemoryLayer(location);
	return { v: 1, layer: location.layer, ...listMemorySummaryPage(layer.dir, query) };
}

/** null when there is no such entry. */
export function forgetMemoryAsUser(
	location: MemoryLocation,
	file: string,
	options?: ForgetOptions,
): MemoryChange | null {
	return openMemoryLayer(location).forget(USER_AUTHOR, file, options);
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

export {
	ACCESS_STATS_DB_FILE,
	type AccessHitInput,
	type BatchAccessResult,
	defaultAccessStatsDbPath,
	getAccessStatsMap,
	type MemoryAccessStat,
	memoryAccessEntryKey,
	recordAccessHits,
} from "./memory/access-stats.js";
export {
	CHRONOLOGY_EXTRACTION_RULES,
	earliestValidSentAt,
	guardCompletedAt,
	hasExplicitCompletionEvidence,
	isExpiredMemory,
	isIsoDateOrTimestamp,
	isIsoTimestampWithTimezone,
	isPromiseWithoutCompletion,
	type MemoryChronology,
	type MergeChronologyOptions,
	mergeChronology,
	mergeChronologyMany,
	normalizeChronology,
	parseChronologyEpoch,
	parseChronologyFields,
	serializeChronologyLines,
} from "./memory/chronology.js";
export {
	type CreateExtractionStateOptions,
	createExtractionState,
	type DataBeforeIndexResult,
	isMemoryExtractionStatus,
	MEMORY_EXTRACTION_STATUSES,
	type MemoryExtractionStateRecord,
	type MemoryExtractionStatus,
	saveMemoryDataBeforeIndex,
	shouldRetryExtraction,
	transitionExtractionState,
} from "./memory/extraction-state.js";
export { copyProjectMemories, projectMemoryCount } from "./memory/migrate.js";
export {
	FASTBRAIN_DECIDE_TOPIC,
	FASTBRAIN_OUTCOME_TOPIC,
	listPendingMemoryProposals,
	listResolvedIdempotencyKeys,
	MAX_USER_QUOTE_CHARS,
	MEMORY_PROPOSAL_ENTRY,
	MEMORY_RESOLUTION_ENTRY,
	MEMORY_WRITE_GATE_QUESTION,
	type MemoryProposalBasis,
	MemoryProposalError,
	type MemoryProposalResolutionEntry,
	type PendingMemoryProposal,
	type ResolveMemoryProposalInput,
	type ResolveMemoryProposalResult,
	resolveMemoryProposal,
} from "./memory/proposals.js";
export {
	buildSleepReadOnlySnapshot,
	type ConsolidationConflict,
	type ConsolidationCorePromotion,
	type ConsolidationMergeAction,
	type ConsolidationSupersedeAction,
	type SleepAutoAppliedRecord,
	type SleepReadOnlyEntrySnapshot,
	type SleepReadOnlySnapshot,
	type SleepSemanticConsolidatorFn,
	type StrictConsolidationPlan,
	validateConsolidationPlan,
} from "./memory/sleep-consolidate.js";
export {
	comparePrimaryCandidate,
	computeNextScheduledAt,
	cosineSimilarity,
	DEFAULT_CATCHUP_THRESHOLD_MS,
	DEFAULT_SLEEP_WINDOW_HOUR,
	type EmbeddingBatchResult,
	type GrayZonePair,
	L2_NEAR_DUPLICATE_THRESHOLD,
	L3_GRAY_ZONE_MIN,
	type PrimaryRankCandidate,
	type RunSleepHygieneOptions,
	readSleepHygieneState,
	runSleepHygiene,
	SLEEP_HYGIENE_STATE_FILE,
	type SleepEmbedTextsFn,
	type SleepGrayZoneReviewerFn,
	type SleepHygieneReport,
	type SleepHygieneScheduleState,
	type SleepMergeProposal,
	type SleepScheduleReason,
	shouldRunSleepHygiene,
	writeSleepHygieneState,
} from "./memory/sleep-hygiene.js";
export {
	type ApplyMergeProposalInput,
	type ApplyMergeProposalResult,
	applyMergeProposalAtomic,
	type MergedVectorRecord,
	type MergeVectorWriter,
	SleepMergeError,
	type SleepMergeErrorCode,
} from "./memory/sleep-merge.js";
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
