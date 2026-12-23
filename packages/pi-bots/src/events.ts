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
	eventEmit: "pi-bots:event.emit/v1",
	botMessage: "pi-bots:bot.message/v1",
	botReceipt: "pi-bots:bot.receipt/v1",
});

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
