import {
	MEMORY_CONTEXT_BRAND as RUNTIME_MEMORY_CONTEXT_BRAND,
	MEMORY_CONTEXT_TOPIC as RUNTIME_MEMORY_CONTEXT_TOPIC,
} from "@gyoungwe/node-runtime/bus-protocol";

export const BOT_EVENTS = Object.freeze({
	agentsDirs: "pi-bots:agents.dirs/v1",
	bundledVerify: "pi-bots:bundled.verify/v1",
	approvalConfirm: "pi-bots:approval.confirm/v1",
	slot: "pi-bots:slot/v1",
	sessionSpawn: "pi-bots:session.spawn/v1",
	sessionCompacted: "pi-bots:session.compacted/v1",
	budgetSoftLimit: "pi-bots:budget.soft_limit/v1",
	budgetExtensionRequest: "pi-bots:budget.extension/v1",
	handoffSign: "pi-bots:handoff.sign/v1",
	handoffVerify: "pi-bots:handoff.verify/v1",
	handoffQuery: "pi-bots:handoff.query/v1",
	candidateAdopt: "pi-bots:candidate.adopt/v1",
	itemAnswered: "pi-bots:item.answered/v1",
	waitChanged: "pi-bots:wait.changed/v1",
	waitTriggered: "pi-bots:wait.triggered/v1",
	runState: "pi-bots:run.state/v1",
	runSettled: "pi-bots:run.settled/v1",
	batchSettled: "pi-bots:batch.settled/v1",
	eventEmit: "pi-bots:event.emit/v1",
	botMessage: "pi-bots:bot.message/v1",
	botReceipt: "pi-bots:bot.receipt/v1",
});

export const CHILD_WAKEUP_CUSTOM_TYPE = "drone:child-wakeup/v1" as const;

export const BATCH_FLUSH_REASONS = ["all_settled", "needs_input", "blocked", "failed", "timeout"] as const;

export type BatchFlushReason = (typeof BATCH_FLUSH_REASONS)[number];

export interface ChildWakeupDetails {
	readonly v: 1;
	readonly key: string;
	readonly kind: "single" | "batch";
	readonly runId?: string;
	readonly batchId?: string;
	readonly reason?: BatchFlushReason;
	readonly outcome?: string;
	readonly botName?: string;
	readonly settledCount?: number;
	readonly expectedCount?: number;
	readonly runningCount?: number;
	readonly flushSeq?: number;
}

export const MEMORY_CONTEXT_TOPIC: "pi-core:memory.context" = RUNTIME_MEMORY_CONTEXT_TOPIC;
export const MEMORY_CONTEXT_BRAND: symbol = RUNTIME_MEMORY_CONTEXT_BRAND;

export interface EventBusLike {
	emit(topic: string, payload: unknown): void;
	on(topic: string, handler: (payload: unknown) => void): () => void;
}

export interface RequestReplyResult<T> {
	claimed: boolean;
	value?: T;
}

export interface ChildSessionSpawnResult<THandle> {
	session?: THandle;
	sessionFile?: string;
	resumeSessionFile?: string;
}

export interface BudgetExtensionResult {
	readonly sessionId: string;
	readonly deltaTokens: number;
	readonly totalExtensionTokens: number;
	readonly updatedRootRunIds: string[];
	readonly updatedPlanIds: string[];
}

export interface BudgetSoftLimitEventPayload {
	readonly v: 1;
	readonly sessionId: string;
	readonly rootRunId: string;
	readonly planId?: string;
	readonly usedTokens: number;
	readonly limitTokens: number;
	readonly suggestedDelta: number;
	readonly action: "extend_or_wrap_up";
}

export interface BudgetExtensionRequestReply {
	readonly approved?: boolean;
	readonly deltaTokens?: number;
}

export interface BudgetExtensionRequestPayload {
	readonly v: 1;
	readonly sessionId: string;
	readonly rootRunId: string;
	readonly planId?: string;
	readonly usedTokens: number;
	readonly limitTokens: number;
	readonly suggestedDelta: number;
	readonly reply: (value: BudgetExtensionRequestReply) => void;
}

export type BudgetExtensionEventAck =
	| { readonly ok: true; readonly result: BudgetExtensionResult }
	| { readonly ok: false; readonly error: string };

export interface BudgetExtensionEventPayload {
	readonly v: 1;
	readonly sessionId: string;
	readonly approved: true;
	readonly deltaTokens?: number;
	readonly planId?: string;
	readonly rootRunId?: string;
	readonly agentDir?: string;
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
	readonly reply?: (ack: BudgetExtensionEventAck) => void;
}

export interface BatchMemberSnapshot {
	readonly runId: string;
	readonly dispatchId?: string;
	readonly sessionId?: string;
	readonly botId: string;
	readonly state: string;
	readonly status: string;
	readonly outcome?: string;
	readonly verdict?: string;
	readonly handoffId?: string;
	readonly reportPath?: string;
	readonly blockingReason?: string;
	readonly summary?: string;
	readonly trustTier?: "internal" | "curated_api" | "untrusted";
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
}

export interface BatchSettledEventPayload {
	readonly v: 1;
	readonly batchId: string;
	readonly parentSessionId: string;
	readonly reason: BatchFlushReason;
	readonly key: string;
	readonly flushSeq: number;
	readonly total: number;
	readonly settledCount: number;
	readonly runningCount: number;
	readonly members: readonly BatchMemberSnapshot[];
	readonly summary: string;
	readonly trustTier?: "internal" | "curated_api" | "untrusted";
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
	readonly claim?: () => void;
}

/**
 * Single-responder request-reply over `pi.events` (conventions §3).
 * Responders call `reply(result)` synchronously; `result` may be a Promise.
 */
export async function requestSingle<T>(
	events: EventBusLike,
	topic: string,
	payload: Record<string, unknown>,
): Promise<RequestReplyResult<T>> {
	const replies: unknown[] = [];
	const reply = Object.freeze((value: unknown) => {
		replies.push(value);
	});
	events.emit(topic, Object.freeze({ v: 1, ...payload, reply }));
	if (replies.length === 0) return { claimed: false };
	const resolved = await replies[0];
	return { claimed: true, value: resolved as T };
}

/**
 * Multi-responder collector over `pi.events` (e.g. `pi-bots:agents.dirs/v1`).
 */
export async function requestMany<T>(
	events: EventBusLike,
	topic: string,
	payload: Record<string, unknown>,
): Promise<T[]> {
	const replies: unknown[] = [];
	const reply = Object.freeze((value: unknown) => {
		replies.push(value);
	});
	events.emit(topic, Object.freeze({ v: 1, ...payload, reply }));
	const results: T[] = [];
	for (const item of replies) {
		results.push((await item) as T);
	}
	return results;
}
