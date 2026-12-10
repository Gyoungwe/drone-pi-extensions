export type BotPermission = "ask" | "full";
export type MemoryLayer = "project" | "global";
export type MemoryAccess = "off" | "read" | "readwrite";
export type BotMemoryAccess = Partial<Record<MemoryLayer, MemoryAccess>>;
export type BotSourceKind = "project" | "user" | "bundled";

export interface BotScheduleEntry {
	cron?: string;
	prompt?: string;
	enabled?: boolean;
	[key: string]: unknown;
}

export interface BotDefinition {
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

export type HandoffVerdict = "pass" | "issue" | "blocked";

export interface EvidencePointer {
	path: string;
	lineStart?: number;
	lineEnd?: number;
	quote?: string;
	note?: string;
}

export interface HandoffFinding {
	message: string;
	evidence: EvidencePointer[];
}

export type CandidateStatus = "pending" | "adopted" | "rejected";

export interface HandoffCandidate {
	id: string;
	kind: string;
	title: string;
	summary: string;
	payload?: Record<string, unknown>;
	evidence?: EvidencePointer[];
	status: CandidateStatus;
	decisionNote?: string;
}

export interface ReviewedFileDigest {
	path: string;
	sha256: string;
}

export type HandoffStepStatus = "done" | "skipped" | "blocked";

export interface HandoffStep {
	n: number;
	status: HandoffStepStatus;
	note?: string;
}

export interface HandoffStepsSummary {
	reported: number;
	done: number;
	skipped: number;
	blocked: number;
	expected?: number;
	missingSteps?: number[];
	incomplete: boolean;
	incompleteReason?: string;
}

export interface HandoffRecord {
	v: 1;
	id: string;
	runId: string;
	rootRunId: string;
	parentRunId?: string;
	botId: string;
	itemId?: string;
	isReview: boolean;
	bundledReview: boolean;
	verdict: HandoffVerdict;
	summary: string;
	evidence: EvidencePointer[];
	findings: HandoffFinding[];
	droppedWithoutEvidence: number;
	candidates: HandoffCandidate[];
	reviewedFiles: ReviewedFileDigest[];
	steps?: HandoffStep[];
	stepsSummary?: HandoffStepsSummary;
	signed: boolean;
	signature?: string;
	signatureKeyId?: string;
	createdAt: string;
}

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

export interface RunRecord {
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
	verdict?: HandoffVerdict;
	handoffId?: string;
	cwd: string;
	task: string;
	brief?: HandoffBrief;
	source?: "interactive" | "channel" | "schedule";
	summary?: string;
	tokenUsage: number;
	startedAt: string;
	finishedAt?: string;
}

export interface RunBudget {
	maxDepth: number;
	maxTotalRuns: number;
	maxParallelPerParent: number;
	maxPairRounds: number;
	maxTokens: number;
}

export interface RunContext {
	runId: string;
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
	cwd: string;
	budget: RunBudget;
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

export interface SubagentUpdateDetails {
	v: 1;
	runId: string;
	parentRunId?: string;
	rootRunId: string;
	from: string;
	to: string;
	depth: number;
	round: number;
	verdict?: HandoffVerdict;
	status: RunStatus;
	handoffId?: string;
	source?: "interactive" | "channel" | "schedule";
	stepCount?: number;
	currentAction?: string;
	task?: string;
	brief?: HandoffBrief;
	reviewFiles?: string[];
	activity?: SubagentActivityEvent;
	recentActivities?: SubagentActivityEvent[];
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
	userAgentsDir: string;
}

export const DEFAULT_RUN_BUDGET: RunBudget = Object.freeze({
	maxDepth: 3,
	maxTotalRuns: 12,
	maxParallelPerParent: 3,
	maxPairRounds: 2,
	maxTokens: 500_000,
});
