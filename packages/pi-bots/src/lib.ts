/**
 * Pure Node library and transactional store export (`@gyoungwe/pi-bots`).
 * Zero Pi SDK imports.
 */

export {
	type ParsedSwarmCommand,
	parseSwarmCommandArgs,
	registerSwarmCommand,
	SWARM_COMMAND_DESCRIPTION,
	SWARM_COMMAND_NAME,
	type SwarmCommandOptions,
} from "./commands/swarm.js";
export {
	type BuildSwarmCoordinatorPromptInput,
	buildSwarmCoordinatorPrompt,
	buildSwarmHandoffPrompt,
	buildSwarmRecoverPrompt,
	formatSwarmHelpText,
	formatSwarmStatusReport,
	isValidSwarmPlanId,
	sanitizeSwarmText,
} from "./commands/swarm-prompt.js";
export type {
	BatchFlushReason,
	BatchMemberSnapshot,
	BatchSettledEventPayload,
	BudgetExtensionEventAck,
	BudgetExtensionEventPayload,
	BudgetExtensionRequestPayload,
	BudgetExtensionRequestReply,
	BudgetSoftLimitEventPayload,
	ChildSessionSpawnResult,
	ChildWakeupDetails,
} from "./events.js";
export {
	BATCH_FLUSH_REASONS,
	BOT_EVENTS,
	CHILD_WAKEUP_CUSTOM_TYPE,
	MEMORY_CONTEXT_BRAND,
	MEMORY_CONTEXT_TOPIC,
} from "./events.js";
export {
	buildBatchMemberSnapshot,
	buildBatchWakeupDetails,
	formatBatchMemberLine,
	formatBatchSummary,
	formatBatchSummaryHeader,
	formatBatchWakeupKey,
	isBatchFlushReason,
	isBlockedBatchMember,
	isFailedBatchMember,
	isNeedsInputBatchMember,
	isTerminalBatchState,
	resolveBatchFlushReason,
} from "./runtime/batch-protocol.js";
export {
	type BudgetExtensionResult,
	DEFAULT_BUDGET_EXTENSION_TOKENS,
	extendRootBudget,
	MAX_BUDGET_EXTENSION_TOKENS,
	refreshRootBudgetForSession,
} from "./runtime/budget-guard.js";
export {
	checkDispatchGuards,
	effectivePermission,
	isAgentDirWriteBlocked,
	isReviewWriteBlocked,
	validateBrief,
} from "./runtime/guards.js";
export {
	DEFAULT_BOUNDED_WAIT_MS,
	DEFAULT_SYNC_STALL_MS,
	DEFAULT_SYNC_WAIT_CAP_MS,
	MAX_BOUNDED_WAIT_MS,
} from "./runtime/sync-wait.js";
export * from "./store.js";
export {
	claimReadyTicket,
	invalidateDownstreamOnDigestChange,
	markDelivered,
	recordDeliveryIntent,
	recordReviewQuestionOrRework,
	reserveBudget,
	settleBudget,
} from "./swarm/claims.js";
export {
	buildDeltaFollowUpPayload,
	CACHE_WINDOW_MS,
	DeliveryTelemetry,
	type FollowUpDeliveryPayload,
	MAX_DELTA_DELIVERY_CHARS,
	type TicketDeltaItem,
} from "./swarm/delivery.js";
export {
	BIOINFO_PILOT_SCENARIOS,
	type BioinfoPilotScenario,
	DEFAULT_PILOT_SEEDS,
	evaluateGoNoGo,
	type GoNoGoDecision,
	type PilotAggregateMetrics,
	type PilotBenchmarkReport,
	type PilotPairResult,
	runPilotBenchmark,
} from "./swarm/pilot-benchmark.js";
export { exportPlanLedgerJsonl, isSyncedOrNetworkPath, openPlanDb, PlanDb } from "./swarm/plan-db.js";
export {
	type CreatePlanTicketInput,
	type CreateResearchPlanInput,
	type DeliverySink,
	type FreezePlanBridge,
	type PlanSnapshot,
	ResearchPlanScheduler,
	type SchedulerOptions,
	type SubmitArtifactOptions,
} from "./swarm/scheduler.js";
export {
	assertOperationNotDuplicate,
	assertQuiescentSession,
	assertVisionCapabilityForTicket,
	completeOperationId,
	executeShiftHandover,
	MAX_SHIFT_BRIEF_SUMMARY_CHARS,
	type RegisterOperationInput,
	registerOperationId,
	type SafeInPlaceSetModelInput,
	type SafeInPlaceSetModelResult,
	ShiftHandoverError,
	type ShiftHandoverRequest,
	safeInPlaceSetModel,
	ticketRequiresVision,
} from "./swarm/shift-handover.js";
export {
	detectToolCallIdTruncationCollisions,
	ENDPOINT_APIS,
	ENDPOINT_PROFILES,
	evaluateModelSwitchMatrix,
	getFullEndpointMatrix,
	isEndpointApiKind,
	normalizeToolCallIdForTarget,
} from "./swarm/shift-handover-matrix.js";
export {
	assertValidSwarmMemberId,
	isTicketUnrevealedBlind,
	isValidBoardPostKind,
	isValidMemberStatus,
	isValidSwarmMemberId,
	type ListSwarmBoardPostsOptions,
	type NewSwarmBoardPostInput,
	type RedactedBoardSnapshot,
	type ResearchSwarmBoardPostKind,
	type ResearchSwarmBoardPostRecord,
	type ResearchSwarmMemberCapabilities,
	type ResearchSwarmMemberSnapshot,
	type ResearchSwarmMemberStatus,
	redactBoardSnapshot,
	SWARM_BOARD_POST_KINDS,
	SWARM_MEMBER_STATUSES,
	sanitizeSwarmField,
} from "./swarm/swarm-board-schema.js";
export {
	buildUntaintedFrozenCarrier,
	computeOperationId,
	computePlanHash,
	DEFAULT_MAX_REWORK_ROUNDS,
	isBlindReviewVisibleTo,
	validateParameterCard,
	validateTicketDag,
} from "./swarm/ticket-schema.js";
