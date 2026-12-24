import { stripControlAndInvisible } from "@gyoungwe/node-runtime/text-safety";
import {
	BATCH_FLUSH_REASONS,
	type BatchFlushReason,
	type BatchMemberSnapshot,
	type BatchSettledEventPayload,
	CHILD_WAKEUP_CUSTOM_TYPE,
	type ChildWakeupDetails,
} from "../events.js";
import {
	formatChildOutputWithProvenance,
	mergeTaint,
	normalizeSingleLineSummary,
} from "../types-envelope.js";

export {
	BATCH_FLUSH_REASONS,
	type BatchFlushReason,
	type BatchMemberSnapshot,
	type BatchSettledEventPayload,
	CHILD_WAKEUP_CUSTOM_TYPE,
	type ChildWakeupDetails,
};

const FLUSH_REASON_SET: ReadonlySet<string> = new Set(BATCH_FLUSH_REASONS);
const BLOCKED_STATES: ReadonlySet<string> = new Set(["blocked", "paused", "parked", "stalled"]);

export function isBatchFlushReason(value: unknown): value is BatchFlushReason {
	return typeof value === "string" && FLUSH_REASON_SET.has(value);
}

export function isTerminalBatchState(state: string): boolean {
	return state !== "running" && state !== "queued";
}

export function isNeedsInputBatchMember(member: Pick<BatchMemberSnapshot, "state">): boolean {
	return member.state === "needs_input";
}

export function isBlockedBatchMember(
	member: Pick<BatchMemberSnapshot, "state" | "status" | "outcome">,
): boolean {
	if (isNeedsInputBatchMember(member)) return false;
	return BLOCKED_STATES.has(member.state) || member.outcome === "blocked" || member.status === "blocked";
}

export function isFailedBatchMember(member: Pick<BatchMemberSnapshot, "status" | "outcome">): boolean {
	return (
		member.status === "failed" || member.outcome === "failed" || member.outcome === "stopped_without_report"
	);
}

export function resolveBatchFlushReason(
	members: readonly BatchMemberSnapshot[],
	options?: { timedOut?: boolean },
): BatchFlushReason {
	if (options?.timedOut) return "timeout";
	if (members.some(isNeedsInputBatchMember)) return "needs_input";
	if (members.some(isBlockedBatchMember)) return "blocked";
	if (members.some(isFailedBatchMember)) return "failed";
	return "all_settled";
}

export function formatBatchWakeupKey(batchId: string, flushSeq: number, reason: BatchFlushReason): string {
	return `batch:${batchId}:${flushSeq}:${reason}`;
}

function sanitizeInlineToken(value: string): string {
	return stripControlAndInvisible(value)
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(/\s+/gu, " ")
		.trim();
}

export function formatBatchSummaryHeader(input: {
	batchId: string;
	reason: BatchFlushReason;
	settledCount: number;
	totalCount: number;
	runningCount: number;
}): string {
	return `[subagent-batch ${sanitizeInlineToken(input.batchId)}] reason=${input.reason} (${input.settledCount}/${input.totalCount} settled, ${input.runningCount} running)`;
}

export function formatBatchMemberLine(member: BatchMemberSnapshot): string {
	const statusLabel = sanitizeInlineToken(member.outcome ?? member.status);
	const meta = [`state=${sanitizeInlineToken(member.state)}`, `outcome=${statusLabel}`];
	if (member.verdict) meta.push(`verdict=${sanitizeInlineToken(member.verdict)}`);
	if (member.handoffId) meta.push(`handoff=${sanitizeInlineToken(member.handoffId)}`);
	const details: string[] = [];
	if (member.blockingReason) {
		details.push(`blocking: ${normalizeSingleLineSummary(member.blockingReason, 120)}`);
	}
	if (member.summary) {
		details.push(normalizeSingleLineSummary(member.summary, 140));
	}
	if (member.reportPath) {
		details.push(`report: ${normalizeSingleLineSummary(member.reportPath, 120)}`);
	}
	const tail = details.length > 0 ? ` — ${details.join(" | ")}` : "";
	return `- ${sanitizeInlineToken(member.botId)} (${sanitizeInlineToken(member.runId)}): ${meta.join(", ")}${tail}`;
}

export function formatBatchSummary(input: {
	batchId: string;
	reason: BatchFlushReason;
	members: readonly BatchMemberSnapshot[];
	settledCount: number;
	totalCount?: number;
	runningCount: number;
}): string {
	const totalCount = Math.max(input.totalCount ?? input.members.length, input.members.length);
	const header = formatBatchSummaryHeader({
		batchId: input.batchId,
		reason: input.reason,
		settledCount: input.settledCount,
		totalCount,
		runningCount: input.runningCount,
	});
	const lines = input.members.map(formatBatchMemberLine);
	const mergedProvenance = mergeTaint(...input.members);
	return formatChildOutputWithProvenance([header, ...lines].join("\n"), mergedProvenance);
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
		reportPath?: string;
		blockingReason?: string;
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
		...(outcome.reportPath ? { reportPath: outcome.reportPath } : {}),
		...(outcome.blockingReason ? { blockingReason: outcome.blockingReason } : {}),
		...(outcome.text ? { summary: outcome.text } : {}),
		...mergeTaint(outcome),
	};
}

export function buildBatchWakeupDetails(input: {
	batchId: string;
	flushSeq: number;
	reason: BatchFlushReason;
	settledCount: number;
	totalCount: number;
	runningCount: number;
}): ChildWakeupDetails {
	return {
		v: 1,
		key: formatBatchWakeupKey(input.batchId, input.flushSeq, input.reason),
		kind: "batch",
		batchId: input.batchId,
		reason: input.reason,
		outcome: input.reason,
		settledCount: input.settledCount,
		expectedCount: input.totalCount,
		runningCount: input.runningCount,
		flushSeq: input.flushSeq,
	};
}
