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

export interface HandoffRecord {
	v: 1;
	id: string;
	runId: string;
	rootRunId: string;
	parentRunId?: string;
	botId: string;
	isReview: boolean;
	bundledReview: boolean;
	verdict: HandoffVerdict;
	summary: string;
	evidence: EvidencePointer[];
	findings: HandoffFinding[];
	droppedWithoutEvidence: number;
	candidates: HandoffCandidate[];
	reviewedFiles: ReviewedFileDigest[];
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
}

export interface BotIdentityEntry {
	v: 1;
	botId: string;
	name: string;
	avatar?: string;
}

export interface PiBotsStorePaths {
	agentDir: string;
	dataDir: string;
	handoffsDir: string;
	runsFile: string;
	/** Reserved for B3 Items store (`~/.pi/agent/pi-bots/items.json`). */
	itemsFile: string;
	userAgentsDir: string;
}

export const DEFAULT_RUN_BUDGET: RunBudget = Object.freeze({
	maxDepth: 3,
	maxTotalRuns: 12,
	maxParallelPerParent: 3,
	maxPairRounds: 2,
	maxTokens: 500_000,
});
