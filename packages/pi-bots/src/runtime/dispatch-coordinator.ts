import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS } from "../events.js";
import { compareAndSetRunRecord, listRunRecords, readRunRecord, upsertRunRecord } from "../store/runs.js";
import type { ActiveToolCall, HandoffOutcome, HandoffVerdict, RunRecord, RunState } from "../types.js";
import { mergeTaint, type Provenance } from "../types-envelope.js";
import type { ChildSessionHandle } from "./child-session.js";
import { getRuntimeState } from "./state.js";

export interface LiveDispatch {
	pi: ExtensionAPI;
	record: RunRecord;
	handle: ChildSessionHandle;
	agentDir: string;
	resume: (text: string) => Promise<undefined | (() => void)>;
	parkTimer?: ReturnType<typeof setTimeout>;
	stop: () => Promise<void>;
	stallAfterMs: number;
	cancelRequested?: boolean;
	budgetExhausted?: boolean;
	stallAborted?: boolean;
	stallReason?: string;
	stallTimer?: ReturnType<typeof setTimeout>;
}

export interface DispatchLookup {
	attemptId?: string;
	runId?: string;
	dispatchId?: string;
	sessionId?: string;
}

const byRun = new Map<string, LiveDispatch>();
const bySession = new Map<string, LiveDispatch>();
const locks = new Map<string, Promise<void>>();

function statusForState(state: RunState, outcome?: HandoffOutcome): RunRecord["status"] {
	if (state === "cancelled") return "aborted";
	if (state !== "finished") return "running";
	return outcome === "failed" || outcome === "stopped_without_report" ? "failed" : "completed";
}

async function withRunLock<T>(runId: string, action: () => T | Promise<T>): Promise<T> {
	const previous = locks.get(runId) ?? Promise.resolve();
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const queued = previous.then(() => gate);
	locks.set(runId, queued);
	await previous;
	try {
		return await action();
	} finally {
		release?.();
		if (locks.get(runId) === queued) locks.delete(runId);
	}
}

function emitState(live: LiveDispatch, settled = false): void {
	const record = live.record;
	const payload = {
		v: 1,
		...mergeTaint(record),
		attemptId: record.attemptId,
		generation: record.generation,
		activitySeq: record.activitySeq,
		runId: record.runId,
		dispatchId: record.dispatchId,
		sessionId: record.sessionId,
		sessionFile: record.sessionFile,
		state: record.state,
		outcome: record.outcome,
		verdict: record.verdict,
		status: record.status,
		revision: record.revision,
		handoffId: record.handoffId,
		summary: record.summary,
		lastActivityAt: record.lastActivityAt,
		activeToolCall: record.activeToolCall,
		stalledSince: record.stalledSince,
		stepCount: record.stepCount,
	};
	live.pi.events.emit(BOT_EVENTS.runState, payload);
	if (settled) live.pi.events.emit(BOT_EVENTS.runSettled, payload);
}

function reindexSession(live: LiveDispatch, sessionId: string): void {
	bySession.delete(live.record.sessionId);
	live.record = { ...live.record, sessionId };
	bySession.set(sessionId, live);
}

export function registerLiveDispatch(live: LiveDispatch): void {
	byRun.set(live.record.runId, live);
	bySession.set(live.record.sessionId, live);
	scheduleStallCheck(live);
	emitState(live);
}

export function unregisterLiveDispatch(runId: string): void {
	const live = byRun.get(runId);
	if (!live) return;
	clearTimeout(live.stallTimer);
	clearTimeout(live.parkTimer);
	byRun.delete(runId);
	bySession.delete(live.record.sessionId);
}

export function findLiveDispatch(query: DispatchLookup): LiveDispatch | undefined {
	if (query.runId) return byRun.get(query.runId);
	if (query.sessionId) return bySession.get(query.sessionId);
	if (query.dispatchId)
		return [...byRun.values()].find((entry) => entry.record.dispatchId === query.dispatchId);
	return undefined;
}

export function listLiveDispatches(): LiveDispatch[] {
	return [...byRun.values()].sort((a, b) => b.record.startedAt.localeCompare(a.record.startedAt));
}

export async function transitionDispatch(
	live: LiveDispatch,
	state: RunState,
	patch: Partial<RunRecord> = {},
	options: { expectedRevision?: number; settled?: boolean } = {},
): Promise<RunRecord | undefined> {
	return withRunLock(live.record.runId, () => {
		const current = readRunRecord(live.record.runId, live.agentDir) ?? live.record;
		if (options.expectedRevision !== undefined && options.expectedRevision !== current.revision)
			return undefined;
		const next: RunRecord = {
			...current,
			...patch,
			state,
			status: statusForState(state, patch.outcome ?? current.outcome),
			revision: current.revision + 1,
		};
		const written = compareAndSetRunRecord(current.runId, current.revision, next, live.agentDir);
		if (!written) {
			live.record = readRunRecord(current.runId, live.agentDir) ?? current;
			return undefined;
		}
		live.record = next;
		emitState(live, options.settled);
		scheduleStallCheck(live);
		return next;
	});
}

export async function settleDispatch(
	live: LiveDispatch,
	input: {
		outcome: HandoffOutcome;
		verdict?: HandoffVerdict;
		handoffId: string;
		summary: string;
		expectedRevision?: number;
	},
): Promise<RunRecord | undefined> {
	const state: RunState =
		input.outcome === "blocked" ? "needs_input" : input.outcome === "cancelled" ? "cancelled" : "finished";
	return transitionDispatch(
		live,
		state,
		{
			pendingDelivery: undefined,
			outcome: input.outcome,
			...(input.verdict ? { verdict: input.verdict } : {}),
			handoffId: input.handoffId,
			summary: input.summary.slice(0, 4000),
			finishedAt: state === "finished" || state === "cancelled" ? new Date().toISOString() : undefined,
		},
		{ expectedRevision: input.expectedRevision, settled: true },
	);
}

export async function recordDispatchActivity(
	live: LiveDispatch,
	input: { lastActivityAt: string; activeToolCall?: ActiveToolCall; stepCount?: number },
): Promise<void> {
	await withRunLock(live.record.runId, () => {
		const current = readRunRecord(live.record.runId, live.agentDir) ?? live.record;
		const next: RunRecord = {
			...current,
			activitySeq: (current.activitySeq ?? 0) + 1,
			lastActivityAt: input.lastActivityAt,
			...(input.activeToolCall ? { activeToolCall: input.activeToolCall } : { activeToolCall: undefined }),
			...(input.stepCount !== undefined ? { stepCount: input.stepCount } : {}),
			stalledSince: undefined,
		};
		upsertRunRecord(next, live.agentDir);
		live.record = next;
		if (current.stalledSince) emitState(live);
		scheduleStallCheck(live);
	});
}

function scheduleStallCheck(live: LiveDispatch): void {
	clearTimeout(live.stallTimer);
	if (live.record.state !== "running" || live.record.activeToolCall) return;
	const observedAt = live.record.lastActivityAt ?? live.record.startedAt;
	live.stallTimer = setTimeout(() => {
		void markStalled(live, observedAt);
	}, live.stallAfterMs);
	live.stallTimer.unref?.();
}

async function markStalled(live: LiveDispatch, observedAt: string): Promise<void> {
	await withRunLock(live.record.runId, () => {
		const current = readRunRecord(live.record.runId, live.agentDir) ?? live.record;
		if (current.state !== "running" || current.activeToolCall || current.lastActivityAt !== observedAt)
			return;
		const stalledSince = new Date().toISOString();
		live.record = { ...current, stalledSince, activitySeq: (current.activitySeq ?? 0) + 1 };
		upsertRunRecord(live.record, live.agentDir);
		emitState(live);
	});
}

export async function sendToDispatch(
	live: LiveDispatch,
	text: string,
	sender: "parent" | "user",
	source?: Provenance,
): Promise<RunRecord | undefined> {
	const observed = live.record;
	if (observed.pendingDelivery || !["running", "needs_input", "paused"].includes(observed.state))
		return undefined;
	const message = `[${sender}] ${text}`;
	const id = randomUUID();
	const steering = observed.state === "running";
	const pending = await transitionDispatch(
		live,
		observed.state,
		{
			pendingDelivery: { id, message },
			...mergeTaint(observed, source),
		},
		{ expectedRevision: observed.revision },
	);
	if (!pending) return undefined;
	const context = getRuntimeState().runContexts.get(pending.sessionId);
	if (context) Object.assign(context, mergeTaint(pending));
	let start: undefined | (() => void);
	try {
		if (steering) {
			const deliver = live.handle.steer ?? live.handle.followUp;
			if (!deliver) throw new Error("This child session does not support steering or follow-up messages.");
			await deliver(message);
			start = undefined;
		} else start = await live.resume(message);
	} catch (error) {
		await transitionDispatch(
			live,
			pending.state,
			{ pendingDelivery: undefined },
			{ expectedRevision: pending.revision },
		);
		throw error;
	}
	const next = await transitionDispatch(
		live,
		"running",
		{
			pendingDelivery: undefined,
			lastActivityAt: new Date().toISOString(),
			stalledSince: undefined,
			...(steering
				? {}
				: {
						attemptId: id,
						generation: (pending.generation ?? 1) + 1,
						outcome: undefined,
						verdict: undefined,
						handoffId: undefined,
						finishedAt: undefined,
						nudgeCount: 0,
					}),
		},
		{ expectedRevision: pending.revision },
	);
	if (next) {
		clearTimeout(live.parkTimer);
		start?.();
	}
	return next;
}

export async function stopDispatch(live: LiveDispatch): Promise<void> {
	await live.stop();
}

export async function waitForDispatch(
	lookup: DispatchLookup,
	waitMs: number,
): Promise<RunRecord | undefined> {
	const deadline = Date.now() + waitMs;
	let current = resolveRun(lookup);
	while (current && Date.now() < deadline) {
		if (
			current.state === "parked" ||
			current.state === "finished" ||
			current.state === "needs_input" ||
			current.state === "cancelled"
		)
			return current;
		await new Promise<void>((resolve) =>
			setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))),
		);
		current = readRunRecord(current.runId);
	}
	return current;
}

function resolveRun(lookup: DispatchLookup): RunRecord | undefined {
	const live = findLiveDispatch(lookup);
	if (live) return live.record;
	if (lookup.runId) return readRunRecord(lookup.runId);
	return listRunRecords().find(
		(record) =>
			(lookup.dispatchId && record.dispatchId === lookup.dispatchId) ||
			(lookup.sessionId && record.sessionId === lookup.sessionId),
	);
}

export function rebindDispatchSession(live: LiveDispatch, sessionId: string, sessionFile?: string): void {
	reindexSession(live, sessionId);
	if (sessionFile) live.record = { ...live.record, sessionFile };
}

export function resetDispatchesForTests(): void {
	for (const runId of byRun.keys()) unregisterLiveDispatch(runId);
	locks.clear();
}
