import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { caller } from "../runtime/dispatch-access.js";
import { getRuntimeState } from "../runtime/state.js";
import { recordSupervisorAskToItem } from "../store/items.js";
import { saveBotMessage } from "../store/messages.js";
import { mergeTaint, normalizeSingleLineSummary, sanitizeBotText } from "../types-envelope.js";
import { emitBotMessageEvent, executeUnifiedReport, resolveCallerBotId } from "./bot-comm.js";
import { handoffReportParameters } from "./handoff-schema.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

async function executeContactSupervisor(
	pi: ExtensionAPI | undefined,
	rawParams: unknown,
	ctx: ExtensionContext,
) {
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

	const from = resolveCallerBotId(sessionId);
	const envelopeKind = params.kind === "progress_update" ? "status" : "question";
	const envelope = saveBotMessage({
		...mergeTaint(caller(sessionId).run),
		id: `msg-${randomUUID().slice(0, 10)}`,
		version: 2,
		kind: envelopeKind,
		from,
		to: "main",
		subject: normalizeSingleLineSummary(params.kind ?? "supervisor"),
		summary: normalizeSingleLineSummary(message),
		body: sanitizeBotText(message),
		createdAt: new Date().toISOString(),
	});
	if (pi) emitBotMessageEvent(pi, envelope, { status: "sent", targetKind: "supervisor" });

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

/** Thin backwards-compatible alias backed by the unified bot message envelope kernel. */
export function makeContactSupervisorTool(pi?: ExtensionAPI): ToolDefinition {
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
		execute: async (_id, rawParams, _signal, _update, ctx) => executeContactSupervisor(pi, rawParams, ctx),
	};
}

/** Thin backwards-compatible alias delegating to the unified `bot_report` kernel. */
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
		execute: async (_id, rawParams, _signal, _update, ctx) =>
			executeUnifiedReport(pi, rawParams, ctx, "handoff_report"),
	};
}
