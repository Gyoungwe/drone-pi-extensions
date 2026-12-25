import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerCoreCommands } from "./commands.js";
import { memoryDirs } from "./memory/locations.js";
import { registerMemoryMaintenance } from "./memory/maintenance.js";
import { migrateLegacyMemory } from "./memory/migrate.js";
import { registerObservations } from "./memory/observations.js";
import { makeMemorySaveTool } from "./memory/tool.js";
import { registerProjectSpace } from "./project-space.js";
import { readCoreSettings } from "./settings.js";
import { makeTodoTool } from "./tools/todo.js";
import { registerTodoReminder } from "./tools/todo-reminder.js";
import { registerUsageStatsObserver } from "./usage-stats.js";

/** Copy 0.x memory (`.pi/memory`, `<agentDir>/memory/global`) once; the old directories stay. */
function migrateMemory(pi: ExtensionAPI, ctx: ExtensionContext) {
	const globalDir = readCoreSettings(pi.getSettings()).globalMemoryDir;
	const global = memoryDirs({ layer: "global", globalDir });
	migrateLegacyMemory(global.legacy, global.dir);
	if (!ctx.isProjectTrusted()) return;
	const project = memoryDirs({ layer: "project", projectPath: ctx.cwd });
	migrateLegacyMemory(project.legacy, project.dir);
}

/**
 * Full entry (`dist/index.mjs`): `todo`, `memory_save` and the `/pi-core-*` commands.
 * Read-only tools live in `dist/index.readonly.mjs`.
 */
export default function piCore(pi: ExtensionAPI) {
	registerCoreCommands(pi);
	registerObservations(pi);
	registerUsageStatsObserver(pi);
	pi.registerTool(makeTodoTool(pi));
	registerTodoReminder(pi);
	pi.registerTool(makeMemorySaveTool(pi));
	pi.on("session_start", (_event, ctx) => {
		migrateMemory(pi, ctx);
		const { legacy } = readCoreSettings(pi.getSettings());
		if (legacy.length && ctx.hasUI)
			ctx.ui.notify(
				`pi-core: rename ${legacy.join(", ")} to the PI_CORE_* names (old names go away in pi-core 2.0).`,
				"warning",
			);
	});
	registerMemoryMaintenance(pi);
	registerProjectSpace(pi);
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
