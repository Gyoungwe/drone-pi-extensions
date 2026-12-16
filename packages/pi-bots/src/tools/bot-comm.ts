import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS } from "../events.js";
import { authorize, caller } from "../runtime/dispatch-access.js";
import { findLiveDispatch, type LiveDispatch, sendToDispatch } from "../runtime/dispatch-coordinator.js";
import { getRuntimeState } from "../runtime/state.js";
import { findBotMessageByRequestId, readBotMessage, saveBotMessage } from "../store/messages.js";
import type { BotMessageEnvelope } from "../types.js";
import {
	mergeTaint,
	normalizeSingleLineSummary,
	sanitizeBotArtifacts,
	sanitizeBotText,
} from "../types-envelope.js";
import { asRecord, parseArtifacts, requiredString } from "./bot-comm-parse.js";
import { botReplyParameters, botSendParameters } from "./bot-comm-schema.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

export { executeUnifiedReport, makeBotReportTool, type UnifiedReportMode } from "./bot-report.js";

const VALID_SEND_TYPES = new Set(["handoff", "question", "status"]);

export function resolveCallerBotId(sessionId: string): string {
	const state = getRuntimeState();
	return state.runContexts.get(sessionId)?.botId ?? state.sessionIdentities.get(sessionId)?.botId ?? "main";
}

export function assertNotForgedSender(params: Record<string, unknown>, from: string, toolName: string): void {
	const forgedFrom =
		"from" in params &&
		params.from !== undefined &&
		(typeof params.from !== "string" || (params.from.trim().length > 0 && params.from.trim() !== from));
	const forgedSender =
		"sender" in params &&
		params.sender !== undefined &&
		(typeof params.sender !== "string" || params.sender.trim() !== from);
	if (forgedFrom || forgedSender) {
		throw new Error(`Cannot forge sender identity in ${toolName}.`);
	}
}

function isCallerReadOnly(sessionId: string) {
	const caps = caller(sessionId);
	return !caps.exec || !caps.egress;
}

export function emitBotMessageEvent(
	pi: ExtensionAPI,
	envelope: BotMessageEnvelope,
	extra: Record<string, unknown> = {},
): void {
	pi.events.emit(BOT_EVENTS.botMessage, {
		v: 2,
		...mergeTaint(envelope),
		id: envelope.id,
		kind: envelope.kind,
		from: envelope.from,
		to: envelope.to,
		subject: envelope.subject,
		summary: envelope.summary,
		...(envelope.requestId ? { requestId: envelope.requestId } : {}),
		...(envelope.inReplyTo ? { inReplyTo: envelope.inReplyTo } : {}),
		...(envelope.outcome ? { outcome: envelope.outcome } : {}),
		...(envelope.verdict ? { verdict: envelope.verdict } : {}),
		createdAt: envelope.createdAt,
		envelope,
		...extra,
	});
}

function trimmedString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function resolveChildTarget(
	params: Record<string, unknown>,
	to: string,
): { live?: LiveDispatch; explicitChild: boolean } {
	const dispatchId = trimmedString(params.dispatchId);
	const sessionId = trimmedString(params.childSessionId);
	const runId = trimmedString(params.runId);
	const explicitChild = Boolean(dispatchId || sessionId || runId);
	const live = explicitChild
		? findLiveDispatch({ dispatchId, sessionId, runId })
		: (findLiveDispatch({ dispatchId: to }) ??
			findLiveDispatch({ sessionId: to }) ??
			findLiveDispatch({ runId: to }));
	return { live, explicitChild };
}

async function deliverToLiveChild(
	pi: ExtensionAPI,
	live: LiveDispatch,
	sessionId: string,
	input: {
		kind: "handoff" | "question" | "status";
		from: string;
		subject: string;
		summary: string;
		body: string;
		requestId?: string;
		artifacts?: BotMessageEnvelope["artifacts"];
	},
) {
	if (isCallerReadOnly(sessionId)) {
		throw new Error("Blocked: read-only review bot cannot send mid-flight instructions to a child bot.");
	}

	const delivered = await sendToDispatch(
		live,
		`[${input.kind}] ${input.subject}\n${input.body}`,
		"parent",
		caller(sessionId).run,
	);
	if (!delivered) {
		throw new Error(`Run ${live.record.runId} is not accepting messages in state ${live.record.state}.`);
	}
	const envelope = saveBotMessage({
		...mergeTaint(caller(sessionId).run),
		id: `msg-${randomUUID().slice(0, 10)}`,
		version: 2,
		kind: input.kind,
		from: input.from,
		to: live.record.to,
		subject: input.subject,
		summary: input.summary,
		body: input.body,
		...(input.requestId ? { requestId: input.requestId } : {}),
		...(input.artifacts ? { artifacts: input.artifacts } : {}),
		createdAt: new Date().toISOString(),
	});
	emitBotMessageEvent(pi, envelope, {
		status: "delivered",
		targetKind: "child",
		runId: live.record.runId,
		dispatchId: live.record.dispatchId,
	});
	return {
		content: [
			{
				type: "text" as const,
				text: `Delivered ${input.kind} ${envelope.id} to child ${live.record.to}: ${input.summary}`,
			},
		],
		details: {
			v: 2,
			envelope,
			targetKind: "child" as const,
			delivered: true,
			runId: live.record.runId,
			dispatchId: live.record.dispatchId,
		},
	};
}

export async function executeBotSend(pi: ExtensionAPI, raw: unknown, ctx: ExtensionContext) {
	const params = asRecord(raw);
	const sessionId = ctx.sessionManager.getSessionId();
	if (isCallerReadOnly(sessionId)) {
		throw new Error("Blocked: read-only review bot cannot invoke bot_send.");
	}
	const from = resolveCallerBotId(sessionId);
	assertNotForgedSender(params, from, "bot_send");
	const to = normalizeSingleLineSummary(requiredString(params, "to"), 80);
	const kind = typeof params.type === "string" ? params.type.trim() : "";
	if (!VALID_SEND_TYPES.has(kind)) {
		throw new Error('bot_send type must be "handoff", "question", or "status".');
	}
	const subject = normalizeSingleLineSummary(requiredString(params, "subject"));
	const summary = normalizeSingleLineSummary(requiredString(params, "summary"));
	const body = sanitizeBotText(requiredString(params, "body"));
	const artifacts = sanitizeBotArtifacts(parseArtifacts(params.artifacts));
	const requestId =
		typeof params.requestId === "string" && params.requestId.trim()
			? params.requestId.trim()
			: kind === "question" || kind === "handoff"
				? `req-${randomUUID().slice(0, 10)}`
				: undefined;

	const { live, explicitChild } = resolveChildTarget(params, to);
	if (explicitChild && !live) {
		throw new Error("No live child bot matched the target dispatchId/childSessionId/runId.");
	}
	const typedKind = kind as "handoff" | "question" | "status";
	if (live) {
		if (isCallerReadOnly(sessionId)) {
			throw new Error("Blocked: read-only review bot cannot send mid-flight instructions to a child bot.");
		}
		authorize(ctx, live.record, {
			runId: trimmedString(params.runId),
			dispatchId: trimmedString(params.dispatchId),
			sessionId: trimmedString(params.childSessionId),
			attemptId: trimmedString(params.attemptId),
		});
		return deliverToLiveChild(pi, live, sessionId, {
			kind: typedKind,
			from,
			subject,
			summary,
			body,
			requestId,
			artifacts,
		});
	}

	const envelope = saveBotMessage({
		...mergeTaint(caller(sessionId).run),
		id: `msg-${randomUUID().slice(0, 10)}`,
		version: 2,
		kind: typedKind,
		from,
		to,
		subject,
		summary,
		body,
		...(requestId ? { requestId } : {}),
		...(artifacts ? { artifacts } : {}),
		createdAt: new Date().toISOString(),
	});
	emitBotMessageEvent(pi, envelope, { status: "sent", targetKind: "peer" });
	return {
		content: [{ type: "text" as const, text: `Sent ${kind} ${envelope.id} to ${to}: ${summary}` }],
		details: { v: 2, envelope, targetKind: "peer" as const, delivered: true },
	};
}

export async function executeBotReply(pi: ExtensionAPI, raw: unknown, ctx: ExtensionContext) {
	const params = asRecord(raw);
	const sessionId = ctx.sessionManager.getSessionId();
	const from = resolveCallerBotId(sessionId);
	assertNotForgedSender(params, from, "bot_reply");
	const messageId = typeof params.messageId === "string" ? params.messageId.trim() : "";
	const requestId = typeof params.requestId === "string" ? params.requestId.trim() : "";
	if (!messageId && !requestId) throw new Error("bot_reply requires messageId or requestId.");
	const target = messageId ? readBotMessage(messageId) : findBotMessageByRequestId(requestId);
	if (!target) throw new Error("Reply target message not found.");
	if (messageId && requestId && target.requestId !== requestId && target.id !== requestId) {
		throw new Error("bot_reply messageId and requestId refer to different messages.");
	}
	if (target.kind !== "question" && target.kind !== "handoff") {
		throw new Error(`bot_reply can only reply to a question or handoff message (got ${target.kind}).`);
	}
	const summary = normalizeSingleLineSummary(requiredString(params, "summary"));
	const body = sanitizeBotText(requiredString(params, "body"));
	const artifacts = sanitizeBotArtifacts(parseArtifacts(params.artifacts));
	const envelope = saveBotMessage({
		...mergeTaint(caller(sessionId).run, target),
		id: `msg-${randomUUID().slice(0, 10)}`,
		version: 2,
		kind: "reply",
		from,
		to: target.from,
		subject: normalizeSingleLineSummary(`Re: ${target.subject}`),
		summary,
		body,
		inReplyTo: target.id,
		requestId: target.requestId ?? target.id,
		...(artifacts ? { artifacts } : {}),
		createdAt: new Date().toISOString(),
	});
	emitBotMessageEvent(pi, envelope, { status: "replied", inReplyTo: target.id });
	return {
		content: [
			{
				type: "text" as const,
				text: `Reply ${envelope.id} sent to ${target.from} (re: ${target.id}): ${summary}`,
			},
		],
		details: { v: 2, envelope, inReplyTo: target.id },
	};
}

export function makeBotSendTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_send",
		label: "Bots · send message",
		description:
			"Send a structured handoff, question, or status message to a peer bot or a running child bot.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: botSendParameters,
		execute: async (_id, raw, _signal, _update, ctx) => executeBotSend(pi, raw, ctx),
	};
}

export function makeBotReplyTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_reply",
		label: "Bots · reply",
		description: "Reply to a received question or handoff message by messageId or requestId.",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: botReplyParameters,
		execute: async (_id, raw, _signal, _update, ctx) => executeBotReply(pi, raw, ctx),
	};
}
