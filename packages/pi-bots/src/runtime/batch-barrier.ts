import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type BatchMemberSnapshot,
	type BatchSettledEventPayload,
	BOT_EVENTS,
	CHILD_WAKEUP_CUSTOM_TYPE,
	type ChildWakeupDetails,
} from "../events.js";
import {
	formatChildOutputWithProvenance,
	mergeTaint,
	normalizeSingleLineSummary,
} from "../types-envelope.js";

export { CHILD_WAKEUP_CUSTOM_TYPE, type ChildWakeupDetails };

interface BatchBarrierState {
	readonly batchId: string;
	readonly parentSessionId: string;
	readonly pi: ExtensionAPI;
	readonly total: number;
	hostManaged: boolean;
	armed: boolean;
	earlyNeedsInputSent: boolean;
	earlyFailedSent: boolean;
	finalSent: boolean;
	readonly reportedEarlySlots: Set<number>;
	readonly members: Map<number, BatchMemberSnapshot>;
}

const activeBatches = new Map<string, BatchBarrierState>();

function isTerminalState(state: string): boolean {
	return state !== "running" && state !== "queued";
}

function isNeedsInput(member: BatchMemberSnapshot): boolean {
	return member.state === "needs_input" || member.outcome === "blocked";
}

function isFailed(member: BatchMemberSnapshot): boolean {
	return (
		member.status === "failed" || member.outcome === "failed" || member.outcome === "stopped_without_report"
	);
}

function formatBatchSummary(
	batchId: string,
	reason: BatchSettledEventPayload["reason"],
	members: readonly BatchMemberSnapshot[],
	settledCount: number,
	runningCount: number,
): string {
	const header = `[subagent-batch ${batchId}] ${reason} (${settledCount}/${members.length} settled, ${runningCount} running)`;
	const lines = members.map((member) => {
		const statusLabel = member.outcome ?? member.status;
		const handoffPart = member.handoffId ? `, handoff=${member.handoffId}` : "";
		const summaryPart = member.summary ? ` — ${normalizeSingleLineSummary(member.summary, 140)}` : "";
		return `- ${member.botId} (${member.runId}): state=${member.state}, outcome=${statusLabel}${handoffPart}${summaryPart}`;
	});
	const mergedProvenance = mergeTaint(...members);
	return formatChildOutputWithProvenance([header, ...lines].join("\n"), mergedProvenance);
}

function emitBatchSettled(
	state: BatchBarrierState,
	reason: BatchSettledEventPayload["reason"],
	settledCount: number,
	runningCount: number,
): void {
	const members = [...state.members.entries()].sort(([a], [b]) => a - b).map(([, snapshot]) => snapshot);
	const mergedProvenance = mergeTaint(...members);
	const summary = formatBatchSummary(state.batchId, reason, members, settledCount, runningCount);
	let claimed = false;
	const payload: BatchSettledEventPayload = {
		v: 1,
		batchId: state.batchId,
		parentSessionId: state.parentSessionId,
		reason,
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
		const details: ChildWakeupDetails = {
			v: 1,
			key: `batch:${state.batchId}:${reason}:${settledCount}/${state.total}`,
			kind: "batch",
			batchId: state.batchId,
			outcome: reason,
			settledCount,
			expectedCount: state.total,
		};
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
	let hasNeedsInput = false;
	let hasFailed = false;
	let hasNewNeedsInput = false;
	let hasNewFailed = false;
	for (const [slotIndex, member] of state.members.entries()) {
		if (isTerminalState(member.state)) settledCount += 1;
		else runningCount += 1;
		const needsInput = isNeedsInput(member);
		const failed = isFailed(member);
		if (needsInput) hasNeedsInput = true;
		if (failed) hasFailed = true;
		if (!state.reportedEarlySlots.has(slotIndex)) {
			if (needsInput) hasNewNeedsInput = true;
			if (failed) hasNewFailed = true;
		}
	}
	if (runningCount === 0) {
		state.finalSent = true;
		activeBatches.delete(state.batchId);
		const reason: BatchSettledEventPayload["reason"] = hasNeedsInput
			? "needs_input"
			: hasFailed
				? "failed"
				: "all_settled";
		emitBatchSettled(state, reason, settledCount, runningCount);
		return;
	}
	if (hasNewNeedsInput && !state.earlyNeedsInputSent) {
		state.earlyNeedsInputSent = true;
		emitBatchSettled(state, "needs_input", settledCount, runningCount);
		return;
	}
	if (hasNewFailed && !state.earlyFailedSent && !state.earlyNeedsInputSent) {
		state.earlyFailedSent = true;
		emitBatchSettled(state, "failed", settledCount, runningCount);
	}
}

export function createBatchBarrier(options: {
	batchId: string;
	parentSessionId: string;
	pi: ExtensionAPI;
	botIds: readonly string[];
	hostManaged?: boolean;
}): void {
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
		hostManaged: Boolean(options.hostManaged),
		armed: false,
		earlyNeedsInputSent: false,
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
	if (existing && isTerminalState(existing.state) && !isTerminalState(snapshot.state)) {
		return;
	}
	if (
		options?.fromFinalize &&
		(!existing || !isTerminalState(existing.state)) &&
		(isNeedsInput(snapshot) || isFailed(snapshot))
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

export function finalizeSyncBatch(batchId: string): void {
	activeBatches.delete(batchId);
}

export function isBatchRunSettledSuppressed(batchId: string | undefined): boolean {
	if (!batchId) return false;
	const state = activeBatches.get(batchId);
	return Boolean(state && !state.finalSent);
}

export function buildBatchMemberSnapshot(
	outcome: {
		runId?: string;
		dispatchId?: string;
		sessionId?: string;
		hostManaged?: boolean;
		state?: string;
		status: string;
		outcome?: string;
		verdict?: string;
		handoffId?: string;
		text?: string;
		trustTier?: "internal" | "curated_api" | "untrusted";
		tainted?: boolean;
		taintSources?: readonly string[];
		details?: { to?: string };
	},
	fallbackBotId: string,
	slotIndex: number,
): BatchMemberSnapshot {
	return {
		runId: outcome.runId ?? `failed-${slotIndex}`,
		...(outcome.dispatchId ? { dispatchId: outcome.dispatchId } : {}),
		...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
		botId: outcome.details?.to ?? fallbackBotId,
		state: outcome.state ?? (outcome.status === "failed" ? "finished" : "running"),
		status: outcome.status,
		...(outcome.outcome ? { outcome: outcome.outcome } : {}),
		...(outcome.verdict ? { verdict: outcome.verdict } : {}),
		...(outcome.handoffId ? { handoffId: outcome.handoffId } : {}),
		...(outcome.text ? { summary: outcome.text } : {}),
		...mergeTaint(outcome),
	};
}

export function startParallelBatch(options: {
	batchId: string;
	parentSessionId: string;
	pi: ExtensionAPI;
	botIds: readonly string[];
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
			if (outcomes.some((o) => o.state === "running")) armBatchBarrier(options.batchId);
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
	activeBatches.clear();
}
