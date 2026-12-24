import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type BatchFlushReason,
	type BatchMemberSnapshot,
	type BatchSettledEventPayload,
	BOT_EVENTS,
	CHILD_WAKEUP_CUSTOM_TYPE,
} from "../events.js";
import { mergeTaint } from "../types-envelope.js";
import {
	buildBatchMemberSnapshot,
	buildBatchWakeupDetails,
	formatBatchSummary,
	formatBatchWakeupKey,
	isBlockedBatchMember,
	isFailedBatchMember,
	isNeedsInputBatchMember,
	isTerminalBatchState,
	resolveBatchFlushReason,
} from "./batch-protocol.js";

export * from "./batch-protocol.js";

interface BatchBarrierState {
	readonly batchId: string;
	readonly parentSessionId: string;
	readonly pi: ExtensionAPI;
	readonly total: number;
	readonly timeoutMs?: number;
	hostManaged: boolean;
	armed: boolean;
	flushSeq: number;
	earlyNeedsInputSent: boolean;
	earlyBlockedSent: boolean;
	earlyFailedSent: boolean;
	finalSent: boolean;
	timer?: ReturnType<typeof setTimeout>;
	readonly reportedEarlySlots: Set<number>;
	readonly members: Map<number, BatchMemberSnapshot>;
}

const activeBatches = new Map<string, BatchBarrierState>();

function clearBatchTimer(state: BatchBarrierState): void {
	if (!state.timer) return;
	clearTimeout(state.timer);
	state.timer = undefined;
}

function removeBatch(state: BatchBarrierState): void {
	state.finalSent = true;
	clearBatchTimer(state);
	if (activeBatches.get(state.batchId) === state) activeBatches.delete(state.batchId);
}

function countBatchMembers(state: BatchBarrierState): { settledCount: number; runningCount: number } {
	let settledCount = 0;
	let runningCount = 0;
	for (const member of state.members.values()) {
		if (isTerminalBatchState(member.state)) settledCount += 1;
		else runningCount += 1;
	}
	return { settledCount, runningCount };
}

function armBatchTimer(state: BatchBarrierState): void {
	if (state.timer || !state.armed || state.finalSent || activeBatches.get(state.batchId) !== state) return;
	if (!state.timeoutMs || !Number.isFinite(state.timeoutMs) || state.timeoutMs <= 0) return;
	state.timer = setTimeout(() => {
		state.timer = undefined;
		flushBatchBarrierOnTimeout(state.batchId);
	}, state.timeoutMs);
	state.timer.unref?.();
}

function emitBatchSettled(
	state: BatchBarrierState,
	reason: BatchFlushReason,
	settledCount: number,
	runningCount: number,
): void {
	const members = [...state.members.entries()].sort(([a], [b]) => a - b).map(([, snapshot]) => snapshot);
	const mergedProvenance = mergeTaint(...members);
	state.flushSeq += 1;
	const flushSeq = state.flushSeq;
	const key = formatBatchWakeupKey(state.batchId, flushSeq, reason);
	const summary = formatBatchSummary({
		batchId: state.batchId,
		reason,
		members,
		settledCount,
		totalCount: state.total,
		runningCount,
	});
	let claimed = false;
	const payload: BatchSettledEventPayload = {
		v: 1,
		batchId: state.batchId,
		parentSessionId: state.parentSessionId,
		reason,
		key,
		flushSeq,
		total: state.total,
		settledCount,
		runningCount,
		members,
		summary,
		...mergedProvenance,
		claim: () => {
			claimed = true;
		},
	};
	state.pi.events.emit(BOT_EVENTS.batchSettled, payload);
	if (!claimed && !state.hostManaged) {
		const details = buildBatchWakeupDetails({
			batchId: state.batchId,
			flushSeq,
			reason,
			settledCount,
			totalCount: state.total,
			runningCount,
		});
		state.pi.sendMessage(
			{
				customType: CHILD_WAKEUP_CUSTOM_TYPE,
				display: false,
				content: summary,
				details,
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	}
}

function maybeFlushBatch(state: BatchBarrierState): void {
	if (!state.armed || state.finalSent) return;
	let settledCount = 0;
	let runningCount = 0;
	let hasNewNeedsInput = false;
	let hasNewBlocked = false;
	let hasNewFailed = false;
	for (const [slotIndex, member] of state.members.entries()) {
		if (isTerminalBatchState(member.state)) settledCount += 1;
		else runningCount += 1;
		if (!state.reportedEarlySlots.has(slotIndex)) {
			if (isNeedsInputBatchMember(member)) hasNewNeedsInput = true;
			else if (isBlockedBatchMember(member)) hasNewBlocked = true;
			if (isFailedBatchMember(member)) hasNewFailed = true;
		}
	}
	if (runningCount === 0) {
		state.finalSent = true;
		removeBatch(state);
		const reason = resolveBatchFlushReason([...state.members.values()]);
		emitBatchSettled(state, reason, settledCount, runningCount);
		return;
	}
	if (hasNewNeedsInput && !state.earlyNeedsInputSent) {
		state.earlyNeedsInputSent = true;
		emitBatchSettled(state, "needs_input", settledCount, runningCount);
		armBatchTimer(state);
		return;
	}
	if (hasNewBlocked && !state.earlyBlockedSent && !state.earlyNeedsInputSent) {
		state.earlyBlockedSent = true;
		emitBatchSettled(state, "blocked", settledCount, runningCount);
		armBatchTimer(state);
		return;
	}
	if (hasNewFailed && !state.earlyFailedSent && !state.earlyNeedsInputSent && !state.earlyBlockedSent) {
		state.earlyFailedSent = true;
		emitBatchSettled(state, "failed", settledCount, runningCount);
	}
	armBatchTimer(state);
}

export function createBatchBarrier(options: {
	batchId: string;
	parentSessionId: string;
	pi: ExtensionAPI;
	botIds: readonly string[];
	hostManaged?: boolean;
	timeoutMs?: number;
}): void {
	const existing = activeBatches.get(options.batchId);
	if (existing) removeBatch(existing);
	const members = new Map<number, BatchMemberSnapshot>();
	for (let index = 0; index < options.botIds.length; index += 1) {
		members.set(index, {
			runId: `pending-${index}`,
			botId: options.botIds[index] ?? "unknown",
			state: "queued",
			status: "running",
		});
	}
	activeBatches.set(options.batchId, {
		batchId: options.batchId,
		parentSessionId: options.parentSessionId,
		pi: options.pi,
		total: options.botIds.length,
		...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
		hostManaged: Boolean(options.hostManaged),
		armed: false,
		flushSeq: 0,
		earlyNeedsInputSent: false,
		earlyBlockedSent: false,
		earlyFailedSent: false,
		finalSent: false,
		reportedEarlySlots: new Set<number>(),
		members,
	});
}

export function recordBatchMemberSnapshot(
	batchId: string,
	slotIndex: number,
	snapshot: BatchMemberSnapshot,
	options?: { hostManaged?: boolean; fromFinalize?: boolean },
): void {
	const state = activeBatches.get(batchId);
	if (!state) return;
	if (options?.hostManaged) state.hostManaged = true;
	const existing = state.members.get(slotIndex);
	if (existing && isTerminalBatchState(existing.state) && !isTerminalBatchState(snapshot.state)) {
		return;
	}
	if (
		options?.fromFinalize &&
		(!existing || !isTerminalBatchState(existing.state)) &&
		(isNeedsInputBatchMember(snapshot) || isBlockedBatchMember(snapshot) || isFailedBatchMember(snapshot))
	) {
		state.reportedEarlySlots.add(slotIndex);
	}
	state.members.set(slotIndex, snapshot);
	maybeFlushBatch(state);
}

export function armBatchBarrier(batchId: string): void {
	const state = activeBatches.get(batchId);
	if (!state) return;
	state.armed = true;
	maybeFlushBatch(state);
}

export function flushBatchBarrierOnTimeout(batchId: string): boolean {
	const state = activeBatches.get(batchId);
	if (!state || state.finalSent) return false;
	state.finalSent = true;
	removeBatch(state);
	const { settledCount, runningCount } = countBatchMembers(state);
	emitBatchSettled(state, "timeout", settledCount, runningCount);
	return true;
}

export function finalizeSyncBatch(batchId: string): void {
	const state = activeBatches.get(batchId);
	if (state) removeBatch(state);
}

export function isBatchRunSettledSuppressed(batchId: string | undefined): boolean {
	if (!batchId) return false;
	const state = activeBatches.get(batchId);
	return Boolean(state && !state.finalSent);
}

export function startParallelBatch(options: {
	batchId: string;
	parentSessionId: string;
	pi: ExtensionAPI;
	botIds: readonly string[];
	timeoutMs?: number;
}) {
	createBatchBarrier(options);
	return {
		batchId: options.batchId,
		onTaskSettled(index: number, outcome: Parameters<typeof buildBatchMemberSnapshot>[0]) {
			recordBatchMemberSnapshot(
				options.batchId,
				index,
				buildBatchMemberSnapshot(outcome, options.botIds[index] ?? "unknown", index),
				{ hostManaged: outcome.hostManaged },
			);
		},
		finalize(outcomes: ReadonlyArray<Parameters<typeof buildBatchMemberSnapshot>[0]>) {
			for (let i = 0; i < outcomes.length; i += 1) {
				recordBatchMemberSnapshot(
					options.batchId,
					i,
					buildBatchMemberSnapshot(outcomes[i], options.botIds[i] ?? "unknown", i),
					{ hostManaged: outcomes[i]?.hostManaged, fromFinalize: true },
				);
			}
			if (outcomes.some((o) => o.state === "running" || o.state === "queued"))
				armBatchBarrier(options.batchId);
			else finalizeSyncBatch(options.batchId);
		},
	};
}

export async function runParallelBatchWithBarrier<
	TItem,
	TOutcome extends Parameters<typeof buildBatchMemberSnapshot>[0] & { details: { to?: string } },
>(options: {
	batchId?: string;
	parentSessionId: string;
	pi: ExtensionAPI;
	tasks: readonly TItem[];
	botIds: readonly string[];
	timeoutMs?: number;
	runItem: (
		item: TItem,
		index: number,
		batch?: { batchId: string; batchSize: number; onSettled: (settled: TOutcome) => void },
	) => Promise<TOutcome>;
	formatError: (
		reason: unknown,
		botId: string,
	) =>
		| TOutcome
		| { status: "failed"; text: string; details: { to: string; status: "failed"; error: string } };
	formatOutcome: (outcome: TOutcome) => string;
}) {
	const batch = options.batchId
		? startParallelBatch({
				batchId: options.batchId,
				parentSessionId: options.parentSessionId,
				pi: options.pi,
				botIds: options.botIds,
				timeoutMs: options.timeoutMs,
			})
		: undefined;
	const results = await Promise.allSettled(
		options.tasks.map((item, index) =>
			options.runItem(
				item,
				index,
				batch
					? {
							batchId: batch.batchId,
							batchSize: options.tasks.length,
							onSettled: (settled) => batch.onTaskSettled(index, settled),
						}
					: undefined,
			),
		),
	);
	const outcomes = results.map((result, index) =>
		result.status === "fulfilled"
			? result.value
			: options.formatError(result.reason, options.botIds[index] ?? "unknown"),
	);
	batch?.finalize(outcomes);
	const allFailed = outcomes.length > 0 && outcomes.every((o) => o.status === "failed");
	return {
		content: [
			{
				type: "text" as const,
				text: outcomes
					.map(
						(o) =>
							`[${o.details.to}] ${"runId" in o && o.runId ? options.formatOutcome(o as TOutcome) : o.text}`,
					)
					.join("\n\n"),
			},
		],
		details: {
			v: 1,
			mode: "parallel",
			...(batch ? { batchId: batch.batchId } : {}),
			runs: outcomes.map((o) => o.details),
		},
		...(allFailed ? { isError: true } : {}),
	};
}

export function resetBatchBarriersForTests(): void {
	for (const state of [...activeBatches.values()]) removeBatch(state);
}
