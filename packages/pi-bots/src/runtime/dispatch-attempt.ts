import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { readRunRecord } from "../store/runs.js";
import type { RunRecord, RunStatus, SubagentUpdateDetails } from "../types.js";
import type { ChildSessionHandle } from "./child-session.js";
import { runCompletionGate } from "./completion-gate.js";
import type { LiveDispatch } from "./dispatch-coordinator.js";
import { transitionDispatch } from "./dispatch-coordinator.js";
import type { DispatchChildInput, PreparedDispatch } from "./dispatch-plan.js";

export interface DispatchChildOutcome {
	runId: string;
	dispatchId: string;
	rootRunId: string;
	parentRunId?: string;
	sessionId: string;
	sessionFile?: string;
	status: RunStatus;
	state: RunRecord["state"];
	outcome?: RunRecord["outcome"];
	verdict?: RunRecord["verdict"];
	handoffId?: string;
	text: string;
	tokenUsage: number;
	details: SubagentUpdateDetails;
}

export interface AttemptOptions {
	input: DispatchChildInput;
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
		runId: record.runId,
		dispatchId: record.dispatchId,
		sessionId: record.sessionId,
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

export function buildOutcome(
	record: RunRecord,
	base: SubagentUpdateDetails,
	handle: ChildSessionHandle,
): DispatchChildOutcome {
	const text = record.summary ?? handle.getLastAssistantText?.() ?? "";
	return {
		runId: record.runId,
		dispatchId: record.dispatchId ?? record.runId,
		rootRunId: record.rootRunId,
		...(record.parentRunId ? { parentRunId: record.parentRunId } : {}),
		sessionId: record.sessionId,
		...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
		status: legacyStatus(record),
		state: record.state,
		...(record.outcome ? { outcome: record.outcome } : {}),
		...(record.verdict ? { verdict: record.verdict } : {}),
		...(record.handoffId ? { handoffId: record.handoffId } : {}),
		text,
		tokenUsage: handle.getTokenUsage?.() ?? record.tokenUsage,
		details: outcomeDetails(record, base),
	};
}

function reportProgress(options: AttemptOptions, text: string): void {
	options.input.onUpdate?.(outcomeDetails(options.live.record, options.prepared.baseDetails), text);
}

async function finishAttempt(options: AttemptOptions): Promise<void> {
	const { prepared, live, finish, resolveSettled } = options;
	const current = readRunRecord(prepared.runCtx.runId, prepared.agentDir) ?? live.record;
	live.record = current;
	if (current.state === "needs_input") {
		reportProgress(options, current.summary ?? "Blocked; awaiting input.");
		resolveSettled(buildOutcome(current, prepared.baseDetails, live.handle));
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
	resolveSettled(buildOutcome(latest, prepared.baseDetails, live.handle));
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
	resolveSettled(buildOutcome(latest, prepared.baseDetails, live.handle));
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
