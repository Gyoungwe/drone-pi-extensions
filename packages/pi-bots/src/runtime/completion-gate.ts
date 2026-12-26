import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS, requestSingle } from "../events.js";
import { getPiBotsPaths } from "../paths.js";
import { deleteHandoff, readHandoff, saveHandoff } from "../store/handoffs.js";
import { readRunRecord, upsertRunRecord } from "../store/runs.js";
import type {
	EvidencePointer,
	HandoffArtifact,
	HandoffCheck,
	HandoffFinding,
	HandoffRecord,
	HandoffStep,
	HandoffStepsSummary,
	HandoffVerdict,
	NullComparisonAudit,
	ReviewedFileDigest,
	ScientificVerdict,
} from "../types.js";
import { mergeTaint } from "../types-envelope.js";
import {
	handoffSignaturePayload,
	normalizeHandoffRecord,
	pickScientificAuditFields,
} from "../types-receipt.js";
import { sanitizeActivityText } from "./child-activity.js";
import { findLiveDispatch, type LiveDispatch, settleDispatch } from "./dispatch-coordinator.js";
import { getRuntimeState } from "./state.js";

const AUTO_NUDGE =
	"If you have completed the task, call bot_report with outcome=succeeded (or failed) and a structured summary. If blocked and you need a decision, call bot_report with outcome=blocked, blockingReason, and openQuestions. Do not exit silently.";

function isDispatchCancelled(live: LiveDispatch): boolean {
	return Boolean(live.cancelRequested || live.record.outcome === "cancelled");
}

export interface ChildReceiptInput {
	verdict: HandoffVerdict;
	outcome: HandoffRecord["outcome"];
	summary: string;
	evidence?: EvidencePointer[];
	findings?: HandoffFinding[];
	droppedWithoutEvidence?: number;
	artifacts?: HandoffArtifact[];
	checksRun?: HandoffCheck[];
	reportPath?: string;
	openQuestions?: string[];
	blockingReason?: string;
	nextAction?: string;
	itemId?: string;
	candidates?: HandoffRecord["candidates"];
	reviewedFiles?: ReviewedFileDigest[];
	steps?: HandoffStep[];
	stepsSummary?: HandoffStepsSummary;
	scientificVerdict?: ScientificVerdict;
	independentUnit?: string;
	nullComparison?: NullComparisonAudit;
	testsExaminedCount?: number;
}

function elapsedMs(startedAt: string): number {
	const started = Date.parse(startedAt);
	return Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0;
}

function getRunIdentity(sessionId: string) {
	const runContext = getRuntimeState().runContexts.get(sessionId);
	const live = runContext ? findLiveDispatch({ runId: runContext.runId }) : findLiveDispatch({ sessionId });
	return {
		runContext,
		live,
		run: live?.record ?? (runContext ? readRunRecord(runContext.runId) : undefined),
	};
}

function baseRecord(options: {
	pi: ExtensionAPI;
	sessionId: string;
	input: ChildReceiptInput;
	lastOutput?: string;
}): HandoffRecord {
	const identity = getRunIdentity(options.sessionId);
	const run = identity.run;
	const bot = identity.runContext?.bot;
	const lastOutput = options.lastOutput
		? sanitizeActivityText(options.lastOutput, 3000).slice(-2000)
		: undefined;
	return {
		v: 2,
		...mergeTaint(run, identity.runContext),
		...{ attemptId: run?.attemptId, generation: run?.generation },
		id: `ho-${randomUUID().slice(0, 10)}`,
		runId: run?.runId ?? identity.runContext?.runId ?? options.sessionId,
		rootRunId: run?.rootRunId ?? identity.runContext?.rootRunId ?? options.sessionId,
		...((run?.parentRunId ?? identity.runContext?.parentRunId)
			? { parentRunId: run?.parentRunId ?? identity.runContext?.parentRunId }
			: {}),
		botId: run?.to ?? bot?.id ?? "unknown",
		...(options.input.itemId ? { itemId: options.input.itemId } : {}),
		isReview: bot?.id === "review",
		bundledReview: Boolean(bot?.id === "review" && bot.bundled && bot.bundledVerified),
		verdict: options.input.verdict,
		outcome: options.input.outcome,
		reportSource: "child",
		summary: options.input.summary.trim(),
		evidence: options.input.evidence ?? [],
		findings: options.input.findings ?? [],
		droppedWithoutEvidence: options.input.droppedWithoutEvidence ?? 0,
		candidates: options.input.candidates ?? [],
		reviewedFiles: options.input.reviewedFiles ?? [],
		...(options.input.steps ? { steps: options.input.steps } : {}),
		...(options.input.stepsSummary ? { stepsSummary: options.input.stepsSummary } : {}),
		...pickScientificAuditFields(options.input),
		...(options.input.artifacts ? { artifacts: options.input.artifacts } : {}),
		...(options.input.checksRun ? { checksRun: options.input.checksRun } : {}),
		...(options.input.reportPath ? { reportPath: options.input.reportPath } : {}),
		...(options.input.openQuestions ? { openQuestions: options.input.openQuestions } : {}),
		...(options.input.blockingReason ? { blockingReason: options.input.blockingReason } : {}),
		...(options.input.nextAction ? { nextAction: options.input.nextAction } : {}),
		...(lastOutput ? { lastOutput } : {}),
		...((run?.sessionId ?? identity.runContext?.sessionId)
			? { sessionId: run?.sessionId ?? identity.runContext?.sessionId }
			: {}),
		...((run?.dispatchId ?? identity.runContext?.dispatchId)
			? { dispatchId: run?.dispatchId ?? identity.runContext?.dispatchId }
			: {}),
		tokenUsage: identity.live?.handle.getTokenUsage?.() ?? run?.tokenUsage ?? 0,
		elapsedMs: run ? elapsedMs(run.startedAt) : 0,
		stepCount: run?.stepCount ?? 0,
		signed: false,
		createdAt: new Date().toISOString(),
	};
}

async function signRecord(pi: ExtensionAPI, record: HandoffRecord): Promise<HandoffRecord> {
	const normalized = normalizeHandoffRecord(record);
	if (!normalized) throw new Error(`Invalid handoff record: ${record.id}`);
	const reply = await requestSingle<{ signature?: string; keyId?: string }>(
		pi.events,
		BOT_EVENTS.handoffSign,
		{
			handoffId: record.id,
			runId: record.runId,
			botId: record.botId,
			verdict: record.verdict,
			isReview: record.isReview,
			reviewedFiles: record.reviewedFiles,
			payload: handoffSignaturePayload(normalized),
		},
	);
	return {
		...normalized,
		signed: Boolean(reply.claimed && typeof reply.value?.signature === "string"),
		...(typeof reply.value?.signature === "string" ? { signature: reply.value.signature } : {}),
		...(typeof reply.value?.keyId === "string" ? { signatureKeyId: reply.value.keyId } : {}),
	};
}

function emitReceipt(pi: ExtensionAPI, sessionId: string, record: HandoffRecord): void {
	pi.events.emit(BOT_EVENTS.eventEmit, {
		v: 1,
		topic: "handoff.completed",
		payload: {
			...mergeTaint(getRunIdentity(sessionId).run, record),
			handoffId: record.id,
			runId: record.runId,
			toBotId: record.botId,
			verdict: record.verdict,
			outcome: record.outcome,
			...(record.itemId ? { itemId: record.itemId } : {}),
		},
		sessionId,
	});
}

const receiptKey = Symbol.for("pi-bots.receipt-writers.v1");
type Writer = (pi: ExtensionAPI, input: ChildReceiptInput) => Promise<HandoffRecord>;
const registry = globalThis as typeof globalThis & { [receiptKey]?: Map<string, Writer> };
registry[receiptKey] ??= new Map<string, Writer>();
const writers = registry[receiptKey];

export async function saveChildReceipt(
	pi: ExtensionAPI,
	sessionId: string,
	input: ChildReceiptInput,
): Promise<HandoffRecord> {
	const identity = getRunIdentity(sessionId);
	const writer = writers.get(sessionId);
	if (!identity.live && writer) return writer(pi, input);
	if (identity.live && (identity.live.cancelRequested || identity.live.record.state !== "running")) {
		throw new Error("This child run is no longer accepting receipts.");
	}
	const live = identity.live;
	const expectedRevision = live?.record.revision;
	const record = await signRecord(pi, baseRecord({ pi, sessionId, input }));
	saveHandoff(record, live?.agentDir ?? getPiBotsPaths().agentDir);
	if (live) {
		try {
			const settled = await settleDispatch(live, {
				outcome: record.outcome,
				verdict: record.verdict,
				handoffId: record.id,
				summary: record.summary,
				expectedRevision,
			});
			if (!settled) throw new Error("Run revision changed before this receipt could settle the attempt.");
		} catch (error) {
			deleteHandoff(record.id, live.agentDir);
			throw error;
		}
	}
	emitReceipt(pi, sessionId, record);
	return record;
}

export async function saveSystemReceipt(
	live: LiveDispatch,
	input: {
		outcome: "failed" | "cancelled" | "stopped_without_report";
		summary: string;
		errorType?: string;
		lastOutput?: string;
	},
): Promise<HandoffRecord> {
	const expectedRevision = live.record.revision;
	const record = await signRecord(live.pi, {
		...baseRecord({
			pi: live.pi,
			sessionId: live.record.sessionId,
			input: {
				verdict: "issue",
				outcome: input.outcome,
				summary: input.summary,
				blockingReason: input.errorType,
			},
			lastOutput: input.outcome === "cancelled" ? undefined : input.lastOutput,
		}),
		verdict: "issue",
		outcome: input.outcome,
		reportSource: "system",
		evidence: [],
	});
	saveHandoff(record, live.agentDir);
	try {
		const settled = await settleDispatch(live, {
			outcome: input.outcome,
			verdict: record.verdict,
			handoffId: record.id,
			summary: record.summary,
			expectedRevision,
		});
		if (!settled) throw new Error("Run revision changed before the system receipt could settle it.");
	} catch (error) {
		deleteHandoff(record.id, live.agentDir);
		throw error;
	}
	emitReceipt(live.pi, live.record.sessionId, record);
	return record;
}

function findNewReceipt(live: LiveDispatch, attempt: LiveDispatch["record"]) {
	const current = live.record;
	if (
		!current.handoffId ||
		current.attemptId !== attempt.attemptId ||
		current.generation !== attempt.generation
	)
		return undefined;
	const receipt = readHandoff(current.handoffId, live.agentDir);
	return receipt?.runId === current.runId &&
		receipt.id === current.handoffId &&
		receipt.sessionId === current.sessionId &&
		receipt.dispatchId === current.dispatchId &&
		("attemptId" in receipt ? receipt.attemptId : undefined) === attempt.attemptId &&
		("generation" in receipt ? receipt.generation : undefined) === attempt.generation
		? receipt
		: undefined;
}

async function setNudgeCount(live: LiveDispatch, count: number): Promise<void> {
	const next = { ...live.record, nudgeCount: count };
	live.record = next;
	upsertRunRecord(next, live.agentDir);
}

export async function runCompletionGate(
	live: LiveDispatch,
	prompt: string,
): Promise<HandoffRecord | undefined> {
	const { sessionId, dispatchId, runId, attemptId, generation } = live.record;
	const writer: Writer = async (pi, input) => {
		if (
			getRunIdentity(sessionId).live !== live ||
			live.record.dispatchId !== dispatchId ||
			live.record.attemptId !== attemptId ||
			live.record.generation !== generation ||
			live.record.runId !== runId ||
			live.record.sessionId !== sessionId
		)
			throw new Error("Child dispatch changed before receipt.");
		return saveChildReceipt(pi, sessionId, input);
	};
	writers.set(sessionId, writer);
	try {
		return await promptAndCheck(live, prompt);
	} finally {
		if (writers.get(sessionId) === writer) writers.delete(sessionId);
	}
}

function saveAbortReasonReceipt(live: LiveDispatch): Promise<HandoffRecord> | undefined {
	if (live.stallAborted) {
		return saveSystemReceipt(live, {
			outcome: "failed",
			summary: live.stallReason ?? "检测到连续重复失败/空跑浪费，已中止。",
			errorType: "StallDetected",
			lastOutput: live.handle.getLastAssistantText?.(),
		});
	}
	if (live.budgetExhausted) {
		return saveSystemReceipt(live, {
			outcome: "failed",
			summary: "Token budget exceeded for root run.",
			errorType: "BudgetExceeded",
			lastOutput: live.handle.getLastAssistantText?.(),
		});
	}
	return undefined;
}

async function promptAndCheck(live: LiveDispatch, prompt: string): Promise<HandoffRecord | undefined> {
	const attempt = live.record;
	try {
		await live.handle.prompt(prompt);
	} catch (error) {
		if (isDispatchCancelled(live)) return undefined;
		const abortReceipt = saveAbortReasonReceipt(live);
		if (abortReceipt) return abortReceipt;
		const name = error instanceof Error ? error.name : "Error";
		const summary = `${name}: ${error instanceof Error ? error.message : String(error)}`;
		return saveSystemReceipt(live, {
			outcome: "failed",
			summary,
			errorType: name,
			lastOutput: live.handle.getLastAssistantText?.(),
		});
	}
	if (isDispatchCancelled(live)) return undefined;
	const receipt = findNewReceipt(live, attempt);
	if (receipt) return receipt;
	if (live.record.state === "finished" || live.record.state === "needs_input") return undefined;
	const abortReceipt = saveAbortReasonReceipt(live);
	if (abortReceipt) return abortReceipt;
	const stopReason = live.handle.getLastStopReason?.();
	const lastError = live.handle.getLastErrorMessage?.()?.trim();
	if (stopReason === "aborted") {
		return saveSystemReceipt(live, { outcome: "cancelled", summary: "Child session was aborted." });
	}
	if (stopReason === "error" || lastError) {
		const summary = lastError || "Child provider request failed.";
		return saveSystemReceipt(live, {
			outcome: "failed",
			summary,
			errorType: "ProviderError",
			lastOutput: live.handle.getLastAssistantText?.(),
		});
	}
	if ((live.record.nudgeCount ?? 0) === 0) {
		await setNudgeCount(live, 1);
		try {
			await live.handle.prompt(AUTO_NUDGE);
		} catch (error) {
			if (isDispatchCancelled(live)) return undefined;
			const nudgeAbort = saveAbortReasonReceipt(live);
			if (nudgeAbort) return nudgeAbort;
			const name = error instanceof Error ? error.name : "Error";
			return saveSystemReceipt(live, {
				outcome: "failed",
				summary: `${name}: ${error instanceof Error ? error.message : String(error)}`,
				errorType: name,
				lastOutput: live.handle.getLastAssistantText?.(),
			});
		}
		if (isDispatchCancelled(live)) return undefined;
		const nudgedReceipt = findNewReceipt(live, attempt);
		if (nudgedReceipt) return nudgedReceipt;
		const nudgeAbort = saveAbortReasonReceipt(live);
		if (nudgeAbort) return nudgeAbort;
	}
	return saveSystemReceipt(live, {
		outcome: "stopped_without_report",
		summary: "Child finished without submitting a structured report after one reminder.",
		lastOutput: live.handle.getLastAssistantText?.(),
	});
}
