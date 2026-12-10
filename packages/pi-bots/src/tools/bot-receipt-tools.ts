import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type ChildReceiptInput, saveChildReceipt } from "../runtime/completion-gate.js";
import { sha256File } from "../store/atomic.js";
import type {
	EvidencePointer,
	HandoffArtifact,
	HandoffCheck,
	HandoffFinding,
	HandoffVerdict,
	ReviewedFileDigest,
} from "../types.js";
import { botAskParentParameters, botReportDoneParameters } from "./handoff-schema.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function parseEvidence(value: unknown): EvidencePointer[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const data = record(item);
		if (typeof data?.path !== "string" || !data.path.trim()) return [];
		return [
			{
				path: data.path.trim(),
				...(typeof data.lineStart === "number" ? { lineStart: data.lineStart } : {}),
				...(typeof data.lineEnd === "number" ? { lineEnd: data.lineEnd } : {}),
				...(typeof data.quote === "string" ? { quote: data.quote } : {}),
				...(typeof data.note === "string" ? { note: data.note } : {}),
			},
		];
	});
}

function parseFindings(value: unknown): HandoffFinding[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const data = record(item);
		const message = typeof data?.message === "string" ? data.message.trim() : "";
		return message ? [{ message, evidence: parseEvidence(data?.evidence) }] : [];
	});
}

export function parseArtifacts(value: unknown): HandoffArtifact[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const data = record(item);
		if (typeof data?.path !== "string" || !data.path.trim()) return [];
		return [
			{
				path: data.path.trim(),
				...(typeof data.kind === "string" ? { kind: data.kind } : {}),
				...(typeof data.summary === "string" ? { summary: data.summary } : {}),
			},
		];
	});
}

export function parseChecks(value: unknown): HandoffCheck[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		const data = record(item);
		if (
			typeof data?.name !== "string" ||
			(data.status !== "passed" && data.status !== "failed" && data.status !== "skipped")
		)
			return [];
		return [
			{
				name: data.name,
				status: data.status,
				...(typeof data.summary === "string" ? { summary: data.summary } : {}),
			},
		];
	});
}

export function reviewedFiles(value: unknown, cwd: string): ReviewedFileDigest[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => {
		if (typeof entry !== "string" || !entry.trim()) return [];
		const path = resolve(cwd, entry.trim());
		const sha256 = sha256File(path);
		return sha256 ? [{ path, sha256 }] : [];
	});
}

export function parseReceiptFields(
	params: Record<string, unknown>,
	cwd: string,
): Pick<ChildReceiptInput, "artifacts" | "checksRun" | "reportPath" | "nextAction" | "reviewedFiles"> {
	return {
		artifacts: parseArtifacts(params.artifacts),
		checksRun: parseChecks(params.checksRun),
		reviewedFiles: reviewedFiles(params.reviewedFiles ?? params.reviewed_files, cwd),
		...(typeof params.reportPath === "string" ? { reportPath: params.reportPath } : {}),
		...(typeof params.nextAction === "string" ? { nextAction: params.nextAction } : {}),
	};
}

function requiredString(params: Record<string, unknown>, key: string): string {
	const value = typeof params[key] === "string" ? params[key].trim() : "";
	if (!value) throw new Error(`${key} is required.`);
	return value;
}

async function executeReportDone(pi: ExtensionAPI, raw: unknown, ctx: ExtensionContext) {
	const params = record(raw) ?? {};
	const outcome = params.outcome === "failed" ? "failed" : "succeeded";
	const verdict = (params.verdict as HandoffVerdict | undefined) ?? (outcome === "failed" ? "issue" : "pass");
	if (outcome === "failed" && verdict === "pass") {
		throw new Error("A failed receipt cannot use verdict pass.");
	}
	const handoff = await saveChildReceipt(pi, ctx.sessionManager.getSessionId(), {
		outcome,
		verdict,
		summary: requiredString(params, "summary"),
		...parseReceiptFields(params, ctx.cwd),
		evidence: parseEvidence(params.evidence),
		findings: parseFindings(params.findings),
	});
	return receiptResult(handoff.id, handoff.outcome, handoff.summary);
}

async function executeAskParent(pi: ExtensionAPI, raw: unknown, ctx: ExtensionContext) {
	const params = record(raw) ?? {};
	const openQuestions = Array.isArray(params.openQuestions)
		? params.openQuestions.filter(
				(value): value is string => typeof value === "string" && value.trim().length > 0,
			)
		: [];
	if (openQuestions.length === 0) throw new Error("openQuestions must include at least one question.");
	const handoff = await saveChildReceipt(pi, ctx.sessionManager.getSessionId(), {
		outcome: "blocked",
		verdict: "blocked",
		summary: requiredString(params, "summary"),
		blockingReason: requiredString(params, "blockingReason"),
		openQuestions,
		...(typeof params.nextAction === "string" ? { nextAction: params.nextAction } : {}),
	});
	return receiptResult(handoff.id, handoff.outcome, handoff.summary);
}

function receiptResult(handoffId: string, outcome: string, summary: string) {
	return {
		content: [{ type: "text" as const, text: `Receipt ${handoffId} saved (${outcome}): ${summary}` }],
		details: { v: 2, handoffId, outcome, summary },
	};
}

export function makeBotReportDoneTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_report_done",
		label: "Bots · report done",
		description: "Submit a final structured receipt when your task is done or has failed.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: botReportDoneParameters,
		execute: async (_id, raw, _signal, _update, ctx) => executeReportDone(pi, raw, ctx),
	};
}

export function makeBotAskParentTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_ask_parent",
		label: "Bots · ask parent",
		description: "Report a blocker and ask the parent for the decision or information needed to continue.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: botAskParentParameters,
		execute: async (_id, raw, _signal, _update, ctx) => executeAskParent(pi, raw, ctx),
	};
}
