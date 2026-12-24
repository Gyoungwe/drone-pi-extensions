/**
 * Transactional store subpath (`@gyoungwe/pi-bots/store`).
 * Zero Pi SDK imports: safe for Drone host main process or plain Node tools.
 */

export { parseBotMarkdown, sha256Text } from "./definition.js";
export { discoverBotsSync as readBotRoster, findBotInRoster } from "./discovery.js";
export { CHILD_WAKEUP_CUSTOM_TYPE, type ChildWakeupDetails } from "./events.js";
export { getPiBotsPaths, projectAgentsDir, resolveAgentDir } from "./paths.js";
export {
	findLatestReviewHandoff,
	type HandoffFilter,
	listHandoffs,
	readHandoff,
	verifyHandoffFiles,
} from "./store/handoffs.js";
export {
	type AskDraft,
	answerItemAsk,
	closeItem,
	closeOrDeleteItem,
	type ItemFilter,
	noteItem,
	type OpenItemInput,
	openItem,
	readItem,
	readItems,
	type UpdateItemInput,
	updateItem,
	VersionConflictError,
} from "./store/items.js";
export {
	type BotMessageFilter,
	findBotMessageByRequestId,
	listBotMessages,
	readBotMessage,
} from "./store/messages.js";
export {
	compareAndSetRunRecord,
	listRunRecords,
	type RunFilter,
	readRunRecord,
	writeRunRecord as upsertRunRecord,
} from "./store/runs.js";
export {
	type CreateWaitInput,
	cancelArmedWaitsForItem,
	cancelWait,
	createWait,
	fireWaitNow,
	listArmedWaits,
	markWaitFired,
	matchWaitFilter,
	readWait,
	readWaits,
	type WaitFilter,
} from "./store/waits.js";
export type {
	DeliveryRecord,
	DeliveryStatus,
	OperationRecord,
	OperationStatus,
	PlanDbBackendKind,
	PlanDbOptions,
} from "./swarm/plan-db.js";
export type {
	QuiescenceState,
	ShiftHandoverBrief,
	ShiftHandoverErrorCode,
	ShiftHandoverResult,
	ShiftTaintInput,
} from "./swarm/shift-handover.js";
export type {
	EndpointApiKind,
	EndpointMatrixEntry,
	EndpointProfile,
	ModelCapabilityDescriptor,
	ModelSwitchMatrixDecision,
	ToolCallIdCollisionGroup,
	ToolCallIdCollisionReport,
} from "./swarm/shift-handover-matrix.js";
export {
	type BotRuntimeLedgerResult,
	type HandoffEntryReadResult,
	type HandoffsLedgerReadResult,
	type MessagesLedgerReadResult,
	type ReadBotRuntimeLedgerOptions,
	type ReadHandoffEntryOptions,
	type ReadHandoffsLedgerOptions,
	type ReadMessagesLedgerOptions,
	type ReadRunsLedgerOptions,
	type RunsLedgerReadResult,
	readBotRuntimeLedger,
	readHandoffLedgerEntry,
	readHandoffsLedger,
	readMessagesLedger,
	readRunsLedger,
} from "./swarm/store-ledger-readers.js";
export {
	type GroupedPlansOverview,
	type IsolatedBlindSessionsResult,
	type ListPlanBoardProjectionsOptions,
	listPlanBoardProjections,
	type PlanBoardListResult,
	type PlanBoardProjectionResult,
	type PlanOverviewItem,
	type PlanProjectGroup,
	type ProjectedPlanBoard,
	type ProjectedPlanStatus,
	type ProjectedTicketSnapshot,
	type ReadGroupedPlansOptions,
	type ReadIsolatedBlindSessionsOptions,
	type ReadPlanBoardOptions,
	readGroupedPlansOverview,
	readIsolatedBlindSessions,
	readPlanBoardProjection,
} from "./swarm/store-projections.js";
export {
	areSameProjectDirsSync,
	canonicalizeProjectDirSync,
	hasPlanStoreFiles,
	type StoreReadDiagnostic,
} from "./swarm/store-readonly-io.js";
export {
	type RedactedBoardSnapshot,
	type ResearchSwarmBoardPostKind,
	type ResearchSwarmBoardPostRecord,
	type ResearchSwarmMemberCapabilities,
	type ResearchSwarmMemberSnapshot,
	type ResearchSwarmMemberStatus,
	redactBoardSnapshot,
} from "./swarm/swarm-board-schema.js";
export type {
	ArtifactDigest,
	BlindVisibility,
	FrozenParameterCarrier,
	ParameterCard,
	ParameterEntry,
	PlanStatus,
	ResearchPlan,
	ResearchTicket,
	TicketKind,
	TicketStatus,
} from "./swarm/ticket-schema.js";
export type {
	ActiveToolCall,
	BotDefinition,
	BotIdentityEntry,
	BotMemoryAccess,
	BotMessageEnvelope,
	BotMessageKind,
	BotPermission,
	BotProposalDetails,
	BotProposalDraft,
	BotScheduleEntry,
	BotSourceKind,
	CandidateStatus,
	EvidencePointer,
	HandoffArtifact,
	HandoffBrief,
	HandoffCandidate,
	HandoffCheck,
	HandoffFinding,
	HandoffOutcome,
	HandoffQueryResult,
	HandoffRecord,
	HandoffRecordInput,
	HandoffRecordV1,
	HandoffReportSource,
	HandoffStep,
	HandoffStepStatus,
	HandoffStepsSummary,
	HandoffVerdict,
	ItemAsk,
	ItemComment,
	ItemRecord,
	ItemStatus,
	MemoryAccess,
	MemoryLayer,
	PiBotsStorePaths,
	Provenance,
	ReviewedFileDigest,
	RunBudget,
	RunContext,
	RunRecord,
	RunState,
	RunStatus,
	SubagentActivityEvent,
	SubagentUpdateDetails,
	TrustTier,
	WaitEventTopic,
	WaitRecord,
	WaitStatus,
} from "./types.js";
export { BOT_PROPOSAL_CUSTOM_TYPE, DEFAULT_RUN_BUDGET } from "./types.js";
export {
	CURATED_API_TOOL_NAMES,
	classifyToolProvenance,
	formatChildOutputWithProvenance,
	MAX_BOT_SUMMARY_LENGTH,
	mergeTaint,
	normalizeSingleLineSummary,
	resolveTrustTier,
	UNTRUSTED_CHILD_DATA_END,
	UNTRUSTED_CHILD_DATA_START,
} from "./types-envelope.js";

import type { DeliveryRecord } from "./swarm/plan-db.js";
import { openPlanDb, type PlanDbOptions } from "./swarm/plan-db.js";
import type { ResearchPlan, ResearchTicket } from "./swarm/ticket-schema.js";

export interface ResearchPlanReadResult {
	readonly plan: ResearchPlan;
	readonly tickets: ResearchTicket[];
	readonly deliveries: DeliveryRecord[];
}

export function readResearchPlan(
	planId: string,
	options: PlanDbOptions = {},
): ResearchPlanReadResult | undefined {
	const db = openPlanDb(options);
	try {
		const plan = db.getPlan(planId);
		if (!plan) return undefined;
		return {
			plan,
			tickets: db.listTickets(planId),
			deliveries: db.listDeliveries(planId),
		};
	} finally {
		db.close();
	}
}

export function listResearchPlans(options: PlanDbOptions = {}): ResearchPlan[] {
	const db = openPlanDb(options);
	try {
		return db.listPlans();
	} finally {
		db.close();
	}
}
