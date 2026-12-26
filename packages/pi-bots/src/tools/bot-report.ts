import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS } from "../events.js";
import { getPiBotsPaths } from "../paths.js";
import { saveChildReceipt } from "../runtime/completion-gate.js";
import { caller } from "../runtime/dispatch-access.js";
import { saveBotMessage } from "../store/messages.js";
import type { BotMessageEnvelope, HandoffOutcome, HandoffRecord, HandoffVerdict } from "../types.js";
import {
	mergeTaint,
	normalizeSingleLineSummary,
	sanitizeBotArtifacts,
	sanitizeBotText,
} from "../types-envelope.js";
import { pickScientificAuditFields } from "../types-receipt.js";
import { assertNotForgedSender, resolveCallerBotId } from "./bot-comm.js";
import {
	asRecord,
	formatReportValidationError,
	parseCandidates,
	parseReceiptFields,
	requiredString,
	validateChecks,
	validateEvidence,
	validateFindings,
	validateScientificAudit,
} from "./bot-comm-parse.js";
import { botReportParameters } from "./bot-comm-schema.js";
import { parseHandoffSteps } from "./handoff-steps.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

const MAX_RECEIPT_SUMMARY_LENGTH = 4000;
const VALID_OUTCOMES = new Set<HandoffOutcome>(["succeeded", "failed", "blocked"]);
const VALID_VERDICTS = new Set<HandoffVerdict>(["pass", "issue", "blocked"]);

export type UnifiedReportMode = "bot_report" | "bot_report_done" | "handoff_report" | "bot_ask_parent";

function emitBotReceiptEvent(pi: ExtensionAPI, handoff: HandoffRecord, envelope: BotMessageEnvelope): void {
	pi.events.emit(BOT_EVENTS.botReceipt, {
		v: 2,
		...mergeTaint(envelope),
		handoffId: handoff.id,
		runId: handoff.runId,
		from: envelope.from,
		to: envelope.to,
		outcome: handoff.outcome,
		verdict: handoff.verdict,
		...pickScientificAuditFields(handoff),
		summary: envelope.summary,
		createdAt: handoff.createdAt,
		envelope,
	});
}

function resolveModeOutcomeAndVerdict(
	mode: UnifiedReportMode,
	params: Record<string, unknown>,
): { outcome: HandoffOutcome; verdict: HandoffVerdict } {
	if (mode === "bot_ask_parent") return { outcome: "blocked", verdict: "blocked" };
	if (mode === "bot_report_done") {
		const outcome: HandoffOutcome = params.outcome === "failed" ? "failed" : "succeeded";
		const verdict =
			(params.verdict as HandoffVerdict | undefined) ?? (outcome === "failed" ? "issue" : "pass");
		if (outcome === "failed" && verdict === "pass")
			throw new Error("A failed receipt cannot use verdict pass.");
		return { outcome, verdict };
	}
	if (mode === "handoff_report") {
		const verdict = params.verdict as HandoffVerdict;
		if (!VALID_VERDICTS.has(verdict)) {
			throw new Error('handoff_report verdict must be "pass", "issue", or "blocked".');
		}
		if (params.outcome === "failed" && verdict === "pass") {
			throw new Error("A failed handoff cannot use verdict pass.");
		}
		if (params.outcome === "blocked" && verdict !== "blocked") {
			throw new Error("A blocked handoff must use verdict blocked.");
		}
		const outcome: HandoffOutcome =
			verdict === "blocked" ? "blocked" : params.outcome === "failed" ? "failed" : "succeeded";
		return { outcome, verdict };
	}
	const outcome = params.outcome as HandoffOutcome;
	if (!VALID_OUTCOMES.has(outcome)) {
		throw new Error('bot_report requires outcome: "succeeded", "failed", or "blocked".');
	}
	const defaultVerdict: HandoffVerdict =
		outcome === "blocked" ? "blocked" : outcome === "failed" ? "issue" : "pass";
	const verdict = (params.verdict as HandoffVerdict | undefined) ?? defaultVerdict;
	if (!VALID_VERDICTS.has(verdict)) {
		throw new Error('bot_report verdict must be "pass", "issue", or "blocked".');
	}
	if (outcome === "failed" && verdict === "pass") throw new Error("A failed report cannot use verdict pass.");
	if (outcome === "blocked" && verdict !== "blocked") {
		throw new Error("A blocked report must use verdict blocked.");
	}
	if (verdict === "blocked" && outcome !== "blocked") {
		throw new Error("Verdict blocked requires outcome blocked.");
	}
	return { outcome, verdict };
}

function formatReportResult(
	mode: UnifiedReportMode,
	receipt: HandoffRecord,
	envelope: BotMessageEnvelope,
	dropped: number,
	candidateCount: number,
) {
	if (mode === "handoff_report") {
		const savedPath = `${getPiBotsPaths().handoffsDir}/${receipt.id}.json`;
		const stepNote = receipt.stepsSummary?.incomplete
			? ` [steps incomplete: ${receipt.stepsSummary.incompleteReason}]`
			: "";
		return {
			content: [
				{
					type: "text" as const,
					text: `Handoff ${receipt.id} saved (${receipt.verdict}, signed=${receipt.signed}, droppedWithoutEvidence=${dropped})${stepNote} at ${savedPath}.`,
				},
			],
			details: {
				v: 1,
				handoffId: receipt.id,
				verdict: receipt.verdict,
				isReview: receipt.isReview,
				signed: receipt.signed,
				droppedWithoutEvidence: dropped,
				candidateCount,
				...(receipt.stepsSummary ? { stepsSummary: receipt.stepsSummary } : {}),
			},
		};
	}
	if (mode === "bot_report_done" || mode === "bot_ask_parent") {
		return {
			content: [
				{
					type: "text" as const,
					text: `Receipt ${receipt.id} saved (${receipt.outcome}): ${receipt.summary}`,
				},
			],
			details: { v: 2, handoffId: receipt.id, outcome: receipt.outcome, summary: receipt.summary },
		};
	}
	return {
		content: [
			{
				type: "text" as const,
				text: `Report ${receipt.id} saved (${receipt.outcome}/${receipt.verdict}): ${envelope.summary}`,
			},
		],
		details: {
			v: 2,
			handoffId: receipt.id,
			outcome: receipt.outcome,
			verdict: receipt.verdict,
			isReview: receipt.isReview,
			signed: receipt.signed,
			invalidItems: 0,
			droppedWithoutEvidence: dropped,
			candidateCount,
			...(receipt.stepsSummary ? { stepsSummary: receipt.stepsSummary } : {}),
			summary: envelope.summary,
			envelope,
		},
	};
}

function buildReportEnvelope(
	sessionId: string,
	params: Record<string, unknown>,
	rawSummary: string,
	receipt: HandoffRecord,
): BotMessageEnvelope {
	const summaryLine = normalizeSingleLineSummary(receipt.summary);
	const body = sanitizeBotText(
		typeof params.body === "string" && params.body.trim() ? params.body : rawSummary,
	);
	const from = resolveCallerBotId(sessionId);
	const to =
		typeof params.to === "string" && params.to.trim() ? normalizeSingleLineSummary(params.to, 80) : "main";
	const artifacts = sanitizeBotArtifacts(receipt.artifacts);
	return saveBotMessage({
		...mergeTaint(caller(sessionId).run, receipt),
		id: `msg-${randomUUID().slice(0, 10)}`,
		version: 2,
		kind: "done",
		from,
		to,
		subject: normalizeSingleLineSummary(`${from} report (${receipt.outcome})`),
		summary: summaryLine,
		body,
		outcome: receipt.outcome,
		verdict: receipt.verdict,
		...(artifacts ? { artifacts } : {}),
		createdAt: receipt.createdAt,
	});
}

function validateReportInputs(
	params: Record<string, unknown>,
	callerBotId: string,
	mode: UnifiedReportMode,
	verdict: HandoffVerdict,
) {
	const evidenceRes = validateEvidence(params.evidence, "evidence");
	const checksRes = validateChecks(params.checksRun);
	const requireEvidence = mode === "handoff_report" || callerBotId === "review";
	const findingsRes = validateFindings(params.findings, requireEvidence);
	const scientificRes = validateScientificAudit(params, {
		isReview: callerBotId === "review",
		verdict,
		checksRun: checksRes.checks,
	});
	const validationIssues = [
		...checksRes.issues,
		...evidenceRes.issues,
		...findingsRes.issues,
		...scientificRes.issues,
	];
	if (validationIssues.length > 0) throw new Error(formatReportValidationError(validationIssues));
	if (
		mode === "handoff_report" &&
		evidenceRes.evidence.length === 0 &&
		verdict !== "blocked" &&
		params.outcome === undefined
	) {
		throw new Error("handoff_report requires at least one evidence pointer with a non-empty path.");
	}
	return {
		evidence: evidenceRes.evidence,
		checks: checksRes.checks,
		findings: findingsRes.findings,
		dropped: findingsRes.dropped,
		scientificFields: scientificRes.fields,
	};
}

export async function executeUnifiedReport(
	pi: ExtensionAPI,
	raw: unknown,
	ctx: ExtensionContext,
	mode: UnifiedReportMode,
) {
	const params = asRecord(raw);
	const sessionId = ctx.sessionManager.getSessionId();
	const callerBotId = resolveCallerBotId(sessionId);
	assertNotForgedSender(params, callerBotId, mode);
	const { outcome, verdict } = resolveModeOutcomeAndVerdict(mode, params);
	const rawSummary = typeof params.summary === "string" ? params.summary.trim() : "";
	if (!rawSummary) {
		throw new Error(
			mode === "handoff_report" ? "handoff_report requires a non-empty summary." : "summary is required.",
		);
	}
	const openQuestions = Array.isArray(params.openQuestions)
		? params.openQuestions.filter((q): q is string => typeof q === "string" && q.trim().length > 0)
		: [];
	if (mode === "bot_ask_parent" && openQuestions.length === 0) {
		throw new Error("openQuestions must include at least one question.");
	}
	const blockingReason =
		mode === "bot_ask_parent"
			? requiredString(params, "blockingReason")
			: typeof params.blockingReason === "string"
				? params.blockingReason
				: undefined;
	const { evidence, checks, findings, dropped, scientificFields } = validateReportInputs(
		params,
		callerBotId,
		mode,
		verdict,
	);
	const candidates = parseCandidates(params.candidates);
	const itemId = typeof params.itemId === "string" && params.itemId.trim() ? params.itemId.trim() : undefined;
	const { steps, stepsSummary } = parseHandoffSteps(params.steps, params.expectedSteps);
	const receipt = await saveChildReceipt(pi, sessionId, {
		verdict,
		outcome,
		summary:
			mode === "bot_report" ? sanitizeBotText(rawSummary).slice(0, MAX_RECEIPT_SUMMARY_LENGTH) : rawSummary,
		evidence,
		findings,
		droppedWithoutEvidence: dropped,
		candidates,
		...parseReceiptFields(params, ctx.cwd),
		...scientificFields,
		checksRun: checks,
		...(blockingReason ? { blockingReason } : {}),
		...(openQuestions.length > 0 ? { openQuestions } : {}),
		...(itemId ? { itemId } : {}),
		...(steps ? { steps } : {}),
		...(stepsSummary ? { stepsSummary } : {}),
	});
	const envelope = buildReportEnvelope(sessionId, params, rawSummary, receipt);
	emitBotReceiptEvent(pi, receipt, envelope);
	return formatReportResult(mode, receipt, envelope, dropped, candidates.length);
}

export function makeBotReportTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_report",
		label: "Bots · report",
		description: "Submit structured completion, failure, or blocker receipt.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: botReportParameters,
		execute: async (_id, raw, _signal, _update, ctx) => executeUnifiedReport(pi, raw, ctx, "bot_report"),
	};
}
