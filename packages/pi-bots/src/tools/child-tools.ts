import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getPiBotsPaths } from "../paths.js";
import { saveChildReceipt } from "../runtime/completion-gate.js";
import { getRuntimeState } from "../runtime/state.js";
import { sha256File } from "../store/atomic.js";
import { recordSupervisorAskToItem } from "../store/items.js";
import type {
	EvidencePointer,
	HandoffCandidate,
	HandoffFinding,
	HandoffOutcome,
	HandoffVerdict,
	ReviewedFileDigest,
} from "../types.js";
import { parseReceiptFields } from "./bot-receipt-tools.js";
import { handoffReportParameters } from "./handoff-schema.js";
import { parseHandoffSteps } from "./handoff-steps.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

const VALID_VERDICTS = new Set<HandoffVerdict>(["pass", "issue", "blocked"]);

function parseEvidence(raw: unknown): EvidencePointer[] {
	if (!Array.isArray(raw)) return [];
	const out: EvidencePointer[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.path !== "string" || rec.path.trim().length === 0) continue;
		out.push({
			path: rec.path.trim(),
			...(typeof rec.lineStart === "number" ? { lineStart: rec.lineStart } : {}),
			...(typeof rec.lineEnd === "number" ? { lineEnd: rec.lineEnd } : {}),
			...(typeof rec.quote === "string" ? { quote: rec.quote } : {}),
			...(typeof rec.note === "string" ? { note: rec.note } : {}),
		});
	}
	return out;
}

function parseFindings(raw: unknown): { findings: HandoffFinding[]; dropped: number } {
	if (!Array.isArray(raw)) return { findings: [], dropped: 0 };
	const findings: HandoffFinding[] = [];
	let dropped = 0;
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const message = typeof rec.message === "string" ? rec.message.trim() : "";
		if (!message) continue;
		const evidence = parseEvidence(rec.evidence);
		if (evidence.length === 0) {
			dropped += 1;
			continue;
		}
		findings.push({ message, evidence });
	}
	return { findings, dropped };
}

function parseCandidates(raw: unknown): HandoffCandidate[] {
	if (!Array.isArray(raw)) return [];
	const out: HandoffCandidate[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const title = typeof rec.title === "string" ? rec.title.trim() : "";
		const kind = typeof rec.kind === "string" ? rec.kind.trim() : "note";
		const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
		if (!title || !summary) continue;
		const evidence = parseEvidence(rec.evidence);
		out.push({
			id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `cand-${randomUUID().slice(0, 8)}`,
			kind,
			title,
			summary,
			...(rec.payload && typeof rec.payload === "object"
				? { payload: rec.payload as Record<string, unknown> }
				: {}),
			...(evidence.length > 0 ? { evidence } : {}),
			status: "pending",
		});
	}
	return out;
}

function collectReviewedFiles(raw: unknown, cwd: string): ReviewedFileDigest[] {
	if (!Array.isArray(raw)) return [];
	const out: ReviewedFileDigest[] = [];
	for (const item of raw) {
		if (typeof item !== "string" || !item.trim()) continue;
		const absPath = resolve(cwd, item.trim());
		const digest = sha256File(absPath);
		if (digest) out.push({ path: absPath, sha256: digest });
	}
	return out;
}

function resolveReportOutcome(verdict: HandoffVerdict, outcome: unknown): HandoffOutcome {
	if (outcome === "failed" && verdict === "pass")
		throw new Error("A failed handoff cannot use verdict pass.");
	if (outcome === "blocked" && verdict !== "blocked")
		throw new Error("A blocked handoff must use verdict blocked.");
	return verdict === "blocked" ? "blocked" : outcome === "failed" ? "failed" : "succeeded";
}

function parseOpenQuestions(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter(
				(question): question is string => typeof question === "string" && question.trim().length > 0,
			)
		: [];
}

async function executeContactSupervisor(rawParams: unknown, ctx: ExtensionContext) {
	const params = (rawParams ?? {}) as {
		kind?: string;
		message?: string;
		options?: string[];
		itemId?: string;
	};
	const sessionId = ctx.sessionManager.getSessionId();
	const bridge = getRuntimeState().parentBridges.get(sessionId);
	const message = typeof params.message === "string" ? params.message.trim() : "";
	if (!message) throw new Error("contact_supervisor requires a non-empty message.");

	if (params.kind === "progress_update") {
		bridge?.sendSteer(message);
		return {
			content: [{ type: "text" as const, text: `Progress forwarded to supervisor: ${message}` }],
			details: { v: 1, kind: "progress_update", delivered: Boolean(bridge) },
		};
	}
	const options = Array.isArray(params.options) ? params.options.filter(Boolean) : [];
	if (!bridge?.hasUI || !bridge.ui) {
		const runCtx = getRuntimeState().runContexts.get(sessionId);
		const item = recordSupervisorAskToItem({
			itemId: typeof params.itemId === "string" ? params.itemId : undefined,
			sessionId,
			runId: runCtx?.runId,
			botId: runCtx?.botId,
			question: message,
			options,
		});
		return {
			content: [
				{
					type: "text" as const,
					text: `Blocked: no interactive UI available to answer ${params.kind ?? "request"}; recorded as needs_you on item ${item.id} (v${item.version}): ${message}`,
				},
			],
			details: { v: 1, kind: params.kind, blocked: true, itemId: item.id, itemVersion: item.version },
		};
	}
	if (params.kind === "need_decision") {
		const answer =
			options.length > 0 ? await bridge.ui.select(message, options) : await bridge.ui.input(message);
		return {
			content: [
				{ type: "text" as const, text: answer ? `Supervisor decision: ${answer}` : "Supervisor cancelled." },
			],
			details: { v: 1, kind: "need_decision", answer: answer ?? null },
		};
	}
	const answer = await bridge.ui.input(message);
	return {
		content: [
			{ type: "text" as const, text: answer ? `Supervisor response: ${answer}` : "Supervisor cancelled." },
		],
		details: { v: 1, kind: "interview_request", answer: answer ?? null },
	};
}

export function makeContactSupervisorTool(): ToolDefinition {
	return {
		name: "contact_supervisor",
		label: "Bots · contact supervisor",
		description:
			"Send a progress update to the parent session or ask the user for a decision / interview input.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: {
			type: "object",
			properties: {
				kind: { type: "string", enum: ["progress_update", "need_decision", "interview_request"] },
				message: { type: "string" },
				options: { type: "array", items: { type: "string" } },
				itemId: { type: "string" },
			},
			required: ["kind", "message"],
			additionalProperties: false,
		},
		execute: async (_id, rawParams, _signal, _update, ctx) => executeContactSupervisor(rawParams, ctx),
	};
}

async function executeHandoffReport(pi: ExtensionAPI, rawParams: unknown, ctx: ExtensionContext) {
	const params = (rawParams ?? {}) as Record<string, unknown>;
	const verdict = params.verdict as HandoffVerdict;
	if (!VALID_VERDICTS.has(verdict)) {
		throw new Error('handoff_report verdict must be "pass", "issue", or "blocked".');
	}
	const summary = typeof params.summary === "string" ? params.summary.trim() : "";
	if (!summary) throw new Error("handoff_report requires a non-empty summary.");
	const evidence = parseEvidence(params.evidence);
	if (evidence.length === 0 && verdict !== "blocked" && params.outcome === undefined) {
		throw new Error("handoff_report requires at least one evidence pointer with a non-empty path.");
	}
	const { findings, dropped } = parseFindings(params.findings);
	const candidates = parseCandidates(params.candidates);
	const reviewedFiles = collectReviewedFiles(params.reviewed_files, ctx.cwd);
	const itemId = typeof params.itemId === "string" && params.itemId.trim() ? params.itemId.trim() : undefined;
	const { steps, stepsSummary } = parseHandoffSteps(params.steps, params.expectedSteps);
	const extras = parseReceiptFields(params, ctx.cwd);
	const outcome = resolveReportOutcome(verdict, params.outcome);
	const openQuestions = parseOpenQuestions(params.openQuestions);
	const record = await saveChildReceipt(pi, ctx.sessionManager.getSessionId(), {
		verdict,
		outcome,
		summary,
		evidence,
		findings,
		droppedWithoutEvidence: dropped,
		candidates,
		...extras,
		reviewedFiles: extras.reviewedFiles ?? reviewedFiles,
		...(typeof params.blockingReason === "string" ? { blockingReason: params.blockingReason } : {}),
		...(openQuestions.length > 0 ? { openQuestions } : {}),
		...(itemId ? { itemId } : {}),
		...(steps ? { steps } : {}),
		...(stepsSummary ? { stepsSummary } : {}),
	});
	const savedPath = `${getPiBotsPaths().handoffsDir}/${record.id}.json`;
	const stepNote = stepsSummary?.incomplete ? ` [steps incomplete: ${stepsSummary.incompleteReason}]` : "";
	return {
		content: [
			{
				type: "text" as const,
				text: `Handoff ${record.id} saved (${verdict}, signed=${record.signed}, droppedWithoutEvidence=${dropped})${stepNote} at ${savedPath}.`,
			},
		],
		details: {
			v: 1,
			handoffId: record.id,
			verdict,
			isReview: record.isReview,
			signed: record.signed,
			droppedWithoutEvidence: dropped,
			candidateCount: candidates.length,
			...(stepsSummary ? { stepsSummary } : {}),
		},
	};
}

export function makeHandoffReportTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "handoff_report",
		label: "Bots · handoff report",
		description:
			"Submit a structured handoff report (pass, issue, or blocked) with evidence pointers, optional steps, and optional candidates.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: handoffReportParameters,
		execute: async (_id, rawParams, _signal, _update, ctx) => executeHandoffReport(pi, rawParams, ctx),
	};
}
