/**
 * Pure Node library and transactional store export (`@gyoungwe/pi-bots`).
 * Zero Pi SDK imports.
 */

export type { ChildSessionSpawnResult } from "./events.js";
export { BOT_EVENTS, MEMORY_CONTEXT_BRAND, MEMORY_CONTEXT_TOPIC } from "./events.js";
export {
	checkDispatchGuards,
	effectivePermission,
	isAgentDirWriteBlocked,
	isReviewWriteBlocked,
	validateBrief,
} from "./runtime/guards.js";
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
	buildUntaintedFrozenCarrier,
	computeOperationId,
	computePlanHash,
	DEFAULT_MAX_REWORK_ROUNDS,
	isBlindReviewVisibleTo,
	validateParameterCard,
	validateTicketDag,
} from "./swarm/ticket-schema.js";
