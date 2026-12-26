import type { Provenance } from "./types-envelope.js";
export type BotPermission = "ask" | "full";
export type MemoryLayer = "project" | "global";
export type MemoryAccess = "off" | "read" | "readwrite";
export type BotMemoryAccess = Partial<Record<MemoryLayer, MemoryAccess>>;
export type BotSourceKind = "project" | "user" | "bundled" | "ephemeral";

export interface BotScheduleEntry {
	cron?: string;
	prompt?: string;
	enabled?: boolean;
	[key: string]: unknown;
}

export interface BotDefinition {
	capabilities?: { exec?: boolean; egress?: boolean };
	id: string;
	idDerived: boolean;
	name: string;
	description: string;
	tools: string[];
	model?: string;
	skills: string[];
	extensions: string[];
	mcpServers: string[];
	memory?: MemoryLayer;
	memoryAccess: BotMemoryAccess;
	permission: BotPermission;
	calls: "*" | string[];
	avatar?: string;
	schedule: BotScheduleEntry[];
	enabled: boolean;
	prompt: string;
	sourceKind: BotSourceKind;
	sourcePath: string;
	sha256: string;
	bundled: boolean;
	bundledVerified: boolean;
	verificationError?: string;
}

export interface HandoffBrief {
	goal: string;
	scope: string;
	acceptance: string;
	verify: string;
	report: string;
}

export type { BotMessageEnvelope, BotMessageKind, Provenance, TrustTier } from "./types-envelope.js";
export type {
	CandidateStatus,
	EvidencePointer,
	HandoffArtifact,
	HandoffCandidate,
	HandoffCheck,
	HandoffFinding,
	HandoffOutcome,
	HandoffRecord,
	HandoffRecordInput,
	HandoffRecordV1,
	HandoffReportSource,
	HandoffStep,
	HandoffStepStatus,
	HandoffStepsSummary,
	HandoffVerdict,
	NullComparisonAudit,
	ReviewedFileDigest,
	ScientificAuditFields,
	ScientificVerdict,
} from "./types-receipt.js";

import type { HandoffOutcome, HandoffRecord, HandoffVerdict } from "./types-receipt.js";

export type RunState = "queued" | "running" | "needs_input" | "paused" | "parked" | "finished" | "cancelled";

export interface HandoffQueryResult {
	found: boolean;
	handoff?: HandoffRecord;
	signed: boolean;
	signatureValid?: boolean;
	filesUnchanged: boolean;
	changedFiles: string[];
	note?: string;
}

export type RunStatus = "running" | "completed" | "failed" | "aborted";

export interface ActiveToolCall {
	toolCallId: string;
	toolName: string;
	startedAt: string;
}

export interface RunRecord extends Provenance {
	pendingDelivery?: { id: string; message: string };
	workspace?: string;
	attemptId?: string;
	generation?: number;
	activitySeq?: number;
	v: 1;
	runId: string;
	rootRunId: string;
	parentRunId?: string;
	sessionId: string;
	parentSessionId?: string;
	from: string;
	to: string;
	depth: number;
	round: number;
	status: RunStatus;
	state: RunState;
	revision: number;
	dispatchId?: string;
	sessionFile?: string;
	outcome?: HandoffOutcome;
	lastActivityAt?: string;
	activeToolCall?: ActiveToolCall;
	stalledSince?: string;
	nudgeCount?: number;
	stepCount?: number;
	verdict?: HandoffVerdict;
	handoffId?: string;
	cwd: string;
	task: string;
	brief?: HandoffBrief;
	source?: "interactive" | "channel" | "schedule";
	summary?: string;
	tokenUsage: number;
	effectiveTokenUsage?: number;
	cacheReadTokens?: number;
	planId?: string;
	dispatchToken?: string;
	batchId?: string;
	batchSize?: number;
	startedAt: string;
	parkedAt?: string;
	finishedAt?: string;
}

export interface RunBudget {
	maxDepth: number;
	maxTotalRuns: number;
	maxParallelPerParent: number;
	maxPairRounds: number;
	maxTokens: number;
	maxTurns?: number;
	maxStall?: number;
}

export interface DispatchUsageSummary {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	costUsd: number;
}

export interface RunContext extends Provenance {
	workspace?: string;
	attemptId?: string;
	generation?: number;
	activitySeq?: number;
	runId: string;
	dispatchId: string;
	rootRunId: string;
	parentRunId?: string;
	sessionId: string;
	parentSessionId: string;
	botId: string;
	bot: BotDefinition;
	callChain: string[];
	depth: number;
	round: number;
	effectivePermission: BotPermission;
	parentHasUser: boolean;
	parentTainted?: boolean;
	cwd: string;
	budget: RunBudget;
	planId?: string;
	batchId?: string;
	batchSize?: number;
}

export interface SubagentActivityEvent {
	seq: number;
	kind: "tool" | "message";
	toolCallId?: string;
	toolName?: string;
	argsSummary?: string;
	text?: string;
	status: "running" | "done" | "error";
	occurredAt: string;
	durationMs?: number;
}

export interface SubagentUpdateDetails extends Provenance {
	workspace?: string;
	attemptId?: string;
	generation?: number;
	activitySeq?: number;
	v: 1;
	runId: string;
	dispatchId?: string;
	sessionId?: string;
	sessionFile?: string;
	state?: RunState;
	outcome?: HandoffOutcome;
	revision?: number;
	lastActivityAt?: string;
	parentRunId?: string;
	rootRunId: string;
	from: string;
	to: string;
	depth: number;
	round: number;
	verdict?: HandoffVerdict;
	status: RunStatus;
	handoffId?: string;
	summary?: string;
	usage?: DispatchUsageSummary;
	batchId?: string;
	batchSize?: number;
	source?: "interactive" | "channel" | "schedule";
	stepCount?: number;
	currentAction?: string;
	task?: string;
	brief?: HandoffBrief;
	reviewFiles?: string[];
	activity?: SubagentActivityEvent;
	recentActivities?: SubagentActivityEvent[];
	/** Swarm ledger member sync failed; the finish is retried on the next research_plan call. */
	memberSyncError?: string;
}

export interface BotIdentityEntry {
	v: 1;
	botId: string;
	name: string;
	avatar?: string;
}

export type ItemStatus = "in_progress" | "waiting" | "needs_you" | "done" | "cancelled";

export interface ItemAsk {
	id: string;
	question: string;
	options?: string[];
	recommended?: number;
	answer?: string;
	answeredAt?: string;
}

export interface ItemComment {
	id: string;
	author: string;
	text: string;
	createdAt: string;
}

export interface ItemRecord {
	id: string;
	projectId: string;
	title: string;
	doneMeans: string;
	description?: string;
	status: ItemStatus;
	waitingOn?: string;
	asks: ItemAsk[];
	comments: ItemComment[];
	linkedSessions: string[];
	linkedRuns: string[];
	linkedHandoffs: string[];
	linkedArtifacts: string[];
	version: number;
	createdAt: string;
	updatedAt: string;
}

export type WaitEventTopic =
	| "compute.job_finished"
	| "handoff.completed"
	| "zotero.item_added"
	| "knowledge.changed";

export type WaitStatus = "armed" | "fired" | "expired" | "cancelled";

export interface WaitRecord {
	id: string;
	itemId?: string;
	botId: string;
	projectId?: string;
	projectDir?: string;
	eventTopic?: WaitEventTopic;
	matchFilter?: Record<string, string>;
	deadlineAt?: string;
	prompt: string;
	once: true;
	status: WaitStatus;
	createdAt: string;
	firedAt?: string;
	firedReason?: string;
}

export interface BotProposalDraft {
	id: string;
	name: string;
	description: string;
	tools: string[];
	skills: string[];
	extensions: string[];
	mcpServers?: string[];
	memory?: MemoryLayer;
	memoryAccess: BotMemoryAccess;
	permission: BotPermission;
	calls: "*" | string[];
	avatar?: string;
	body: string;
}

export interface BotProposalDetails {
	v: 1;
	kind: "bot-proposal";
	draft: BotProposalDraft;
	markdown: string;
	targetPath: string;
	conflicts: string[];
}

export const BOT_PROPOSAL_CUSTOM_TYPE = "pi-bots:proposal";

export interface PiBotsStorePaths {
	agentDir: string;
	dataDir: string;
	handoffsDir: string;
	runsFile: string;
	itemsFile: string;
	waitsFile: string;
	messagesFile: string;
	userAgentsDir: string;
}

export const DEFAULT_RUN_BUDGET: RunBudget = Object.freeze({
	maxDepth: 3,
	maxTotalRuns: 24,
	maxParallelPerParent: 6,
	maxPairRounds: 2,
	maxTokens: 2_000_000,
});
