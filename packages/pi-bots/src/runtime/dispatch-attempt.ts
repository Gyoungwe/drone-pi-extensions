import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { readHandoff } from "../store/handoffs.js";
import { readRunRecord } from "../store/runs.js";
import type {
	DispatchUsageSummary,
	EvidencePointer,
	HandoffRecord,
	RunRecord,
	RunStatus,
	SubagentUpdateDetails,
} from "../types.js";
import { mergeTaint, type Provenance } from "../types-envelope.js";
import type { ChildSessionHandle } from "./child-session.js";
import { sanitizeUsageRecord } from "./child-usage.js";
import { runCompletionGate, saveSystemReceipt } from "./completion-gate.js";
import type { LiveDispatch } from "./dispatch-coordinator.js";
import { transitionDispatch } from "./dispatch-coordinator.js";
import type { DispatchChildInput, PreparedDispatch } from "./dispatch-plan.js";

const MAX_OUTCOME_TEXT_LENGTH = 4000;

export interface DispatchChildOutcome extends Provenance {
	runId: string;
	dispatchId: string;
	rootRunId: string;
	parentRunId?: string;
	sessionId: string;
	sessionFile?: string;
	hostManaged?: boolean;
	status: RunStatus;
	state: RunRecord["state"];
	outcome?: RunRecord["outcome"];
	verdict?: RunRecord["verdict"];
	handoffId?: string;
	summary?: string;
	usage?: DispatchUsageSummary;
	text: string;
	tokenUsage: number;
	details: SubagentUpdateDetails;
}

export interface AttemptOptions {
	input: DispatchChildInput & { parkAfterMs?: number };
	prepared: PreparedDispatch;
	live: LiveDispatch;
	finish: () => Promise<void>;
	resolveSettled: (outcome: DispatchChildOutcome) => void;
}

export function legacyStatus(record: RunRecord): RunStatus {
	if (record.state === "cancelled") return "aborted";
	if (record.state === "finished") {
		return record.outcome === "failed" || record.outcome === "stopped_without_report"
			? "failed"
			: "completed";
	}
	return "running";
}

export function outcomeDetails(record: RunRecord, base: SubagentUpdateDetails): SubagentUpdateDetails {
	return {
		...base,
		...mergeTaint(record),
		attemptId: record.attemptId,
		generation: record.generation,
		activitySeq: record.activitySeq,
		runId: record.runId,
		dispatchId: record.dispatchId,
		sessionId: record.sessionId,
		...(record.batchId ? { batchId: record.batchId } : {}),
		...(record.batchSize !== undefined ? { batchSize: record.batchSize } : {}),
		...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
		state: record.state,
		outcome: record.outcome,
		revision: record.revision,
		lastActivityAt: record.lastActivityAt,
		status: legacyStatus(record),
		...(record.verdict ? { verdict: record.verdict } : {}),
		...(record.handoffId ? { handoffId: record.handoffId } : {}),
	};
}

function formatEvidenceRef(item: EvidencePointer): string {
	const lineRange =
		item.lineStart !== undefined
			? item.lineEnd !== undefined && item.lineEnd !== item.lineStart
				? `:${item.lineStart}-${item.lineEnd}`
				: `:${item.lineStart}`
			: "";
	const extra = [item.note, item.quote].filter(Boolean).join(" — ");
	return extra ? `${item.path}${lineRange} (${extra})` : `${item.path}${lineRange}`;
}

function formatHandoffOutcomeText(handoff: HandoffRecord): string {
	const summary = handoff.summary.trim();
	if (handoff.reportSource === "system") return summary.slice(0, MAX_OUTCOME_TEXT_LENGTH);
	const sections: string[] = [];
	if (summary) sections.push(summary);
	if (handoff.verdict) sections.push(`Verdict: ${handoff.verdict}`);
	if (handoff.findings.length > 0) {
		const lines = handoff.findings.map((finding) => {
			const refs = finding.evidence.map(formatEvidenceRef).join("; ");
			return refs ? `- ${finding.message} [${refs}]` : `- ${finding.message}`;
		});
		sections.push(`Findings:\n${lines.join("\n")}`);
	}
	if (handoff.evidence.length > 0) {
		sections.push(`Evidence:\n${handoff.evidence.map((e) => `- ${formatEvidenceRef(e)}`).join("\n")}`);
	}
	if (handoff.artifacts && handoff.artifacts.length > 0) {
		const lines = handoff.artifacts.map((a) => {
			const kind = a.kind ? ` (${a.kind})` : "";
			const note = a.summary ? `: ${a.summary}` : "";
			return `- ${a.path}${kind}${note}`;
		});
		sections.push(`Artifacts:\n${lines.join("\n")}`);
	}
	if (handoff.checksRun && handoff.checksRun.length > 0) {
		const lines = handoff.checksRun.map(
			(c) => `- ${c.name}: ${c.status}${c.summary ? ` (${c.summary})` : ""}`,
		);
		sections.push(`Checks:\n${lines.join("\n")}`);
	}
	if (handoff.openQuestions && handoff.openQuestions.length > 0) {
		sections.push(`Open questions:\n${handoff.openQuestions.map((q) => `- ${q}`).join("\n")}`);
	}
	const combined = sections.join("\n\n");
	if (combined.length <= MAX_OUTCOME_TEXT_LENGTH) return combined;
	return `${combined.slice(0, MAX_OUTCOME_TEXT_LENGTH - 1).trimEnd()}…`;
}

function resolveOutcomeText(record: RunRecord, handle: ChildSessionHandle, agentDir?: string): string {
	if (record.handoffId) {
		try {
			const handoff = readHandoff(record.handoffId, agentDir);
			if (handoff) return formatHandoffOutcomeText(handoff);
		} catch {
			// Fall back to persisted run summary when handoff file cannot be read.
		}
	}
	if (record.summary !== undefined) return record.summary;
	try {
		return handle.getLastAssistantText?.() ?? "";
	} catch {
		return "";
	}
}

function buildDispatchUsage(record: RunRecord, handle: ChildSessionHandle): DispatchUsageSummary {
	try {
		const usageRec = sanitizeUsageRecord(handle.getUsageRecord?.());
		if (usageRec) {
			return {
				inputTokens: usageRec.usage.input,
				outputTokens: usageRec.usage.output,
				cacheReadTokens: usageRec.usage.cacheRead,
				cacheWriteTokens: usageRec.usage.cacheWrite,
				totalTokens: usageRec.usage.totalTokens,
				costUsd: usageRec.usage.cost.total,
			};
		}
	} catch {
		// Fall back to persisted run counters if the child session is already disposed.
	}
	let handleTotal: number | undefined;
	try {
		handleTotal = handle.getTokenUsage?.();
	} catch {
		// Fall back to persisted run counters if the child session is already disposed.
	}
	const rawTotal = handleTotal ?? record.tokenUsage ?? 0;
	const totalTokens = Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : 0;
	const cacheRead = record.cacheReadTokens ?? 0;
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: Number.isFinite(cacheRead) && cacheRead >= 0 ? cacheRead : 0,
		cacheWriteTokens: 0,
		totalTokens,
		costUsd: 0,
	};
}

export function buildOutcome(
	record: RunRecord,
	base: SubagentUpdateDetails,
	handle: ChildSessionHandle,
	agentDir?: string,
): DispatchChildOutcome {
	const text = resolveOutcomeText(record, handle, agentDir);
	const summary = record.summary?.trim() || text || undefined;
	const usage = buildDispatchUsage(record, handle);
	const details: SubagentUpdateDetails = {
		...outcomeDetails(record, base),
		...(summary ? { summary } : {}),
		usage,
	};
	return {
		...mergeTaint(record),
		runId: record.runId,
		dispatchId: record.dispatchId ?? record.runId,
		rootRunId: record.rootRunId,
		...(record.parentRunId ? { parentRunId: record.parentRunId } : {}),
		sessionId: record.sessionId,
		...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
		...(handle.hostManaged ? { hostManaged: true } : {}),
		status: legacyStatus(record),
		state: record.state,
		...(record.outcome ? { outcome: record.outcome } : {}),
		...(record.verdict ? { verdict: record.verdict } : {}),
		...(record.handoffId ? { handoffId: record.handoffId } : {}),
		...(summary ? { summary } : {}),
		usage,
		text,
		tokenUsage: usage.totalTokens,
		details,
	};
}

function reportProgress(options: AttemptOptions, text: string): void {
	options.input.onUpdate?.(outcomeDetails(options.live.record, options.prepared.baseDetails), text);
}

function schedulePark(options: AttemptOptions) {
	const { live, finish } = options;
	const attempt = live.record.attemptId;
	clearTimeout(live.parkTimer);
	live.parkTimer = setTimeout(() => {
		void (async () => {
			try {
				const current = live.record;
				if (current.state !== "needs_input" || current.attemptId !== attempt) return;
				if (current.pendingDelivery) return schedulePark(options);
				const parked = await transitionDispatch(
					live,
					"parked",
					{
						parkedAt: new Date().toISOString(),
						sessionFile: live.handle.sessionFile ?? current.sessionFile,
					},
					{ expectedRevision: current.revision, settled: true },
				);
				if (parked) await finish();
				else if (live.record.state === "needs_input") schedulePark(options);
			} catch {
				// Best-effort background park; avoid unhandled rejection if session already disposed.
			}
		})();
	}, options.input.parkAfterMs ?? 300000);
	live.parkTimer.unref?.();
}

async function finishAttempt(options: AttemptOptions): Promise<void> {
	const { prepared, live, finish, resolveSettled } = options;
	const current = readRunRecord(prepared.runCtx.runId, prepared.agentDir) ?? live.record;
	live.record = current;
	if (current.state === "needs_input") {
		schedulePark(options);
		reportProgress(options, current.summary ?? "Blocked; awaiting input.");
		resolveSettled(buildOutcome(current, prepared.baseDetails, live.handle, prepared.agentDir));
		return;
	}
	if (current.state === "running") {
		await transitionDispatch(live, "finished", {
			outcome: "failed",
			summary: "Completion gate did not settle.",
		});
	}
	await finish();
	const latest = readRunRecord(prepared.runCtx.runId, prepared.agentDir) ?? live.record;
	live.record = latest;
	reportProgress(options, latest.summary ?? `Run ${latest.state}.`);
	resolveSettled(buildOutcome(latest, prepared.baseDetails, live.handle, prepared.agentDir));
}

async function failAttempt(options: AttemptOptions, error: unknown): Promise<void> {
	const { prepared, live, finish, resolveSettled } = options;
	const message = errorMessage(error);
	if (live.record.state === "running") {
		await transitionDispatch(live, "finished", { outcome: "failed", summary: message });
	}
	await finish();
	const latest = readRunRecord(prepared.runCtx.runId, prepared.agentDir) ?? live.record;
	live.record = latest;
	reportProgress(options, message);
	resolveSettled(buildOutcome(latest, prepared.baseDetails, live.handle, prepared.agentDir));
}

export function createStopHandler(
	live: LiveDispatch,
	prepared: PreparedDispatch,
	finish: () => Promise<void>,
	resolveSettled: (outcome: DispatchChildOutcome) => void,
): () => Promise<void> {
	return async () => {
		live.cancelRequested = true;
		try {
			const current = readRunRecord(live.record.runId, live.agentDir) ?? live.record;
			live.record = current;
			if (current.state !== "finished" && current.state !== "cancelled") {
				try {
					await saveSystemReceipt(live, {
						outcome: "cancelled",
						summary: "Child run was explicitly cancelled.",
					});
				} catch (error) {
					const latest = readRunRecord(live.record.runId, live.agentDir) ?? live.record;
					live.record = latest;
					if (latest.state !== "finished" && latest.state !== "cancelled") throw error;
				}
			}
		} finally {
			try {
				await live.handle.abort?.();
			} finally {
				await finish();
				resolveSettled(buildOutcome(live.record, prepared.baseDetails, live.handle, prepared.agentDir));
			}
		}
	};
}

export function createAttemptRunner(options: AttemptOptions): (prompt: string) => Promise<void> {
	let runningAttempt: Promise<void> | undefined;
	const runAgain = async (prompt: string) => {
		runningAttempt = (async () => {
			try {
				await runCompletionGate(options.live, prompt);
				await finishAttempt(options);
			} catch (error) {
				await failAttempt(options, error);
			}
		})().finally(() => {
			runningAttempt = undefined;
		});
		await runningAttempt;
	};
	return async (prompt) => {
		if (runningAttempt) {
			await runningAttempt;
			if (options.live.record.state === "running") await runAgain(prompt);
			return;
		}
		await runAgain(prompt);
	};
}
