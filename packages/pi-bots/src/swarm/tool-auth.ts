import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { botCapabilities } from "../definition.js";
import { requestSingle } from "../events.js";
import { getRuntimeState } from "../runtime/state.js";
import { assertTicketMutationAuthorized } from "./auto-bind.js";
import type { PlanDb } from "./plan-db.js";
import type { FreezePlanBridge, SessionTaintInput } from "./scheduler-ops.js";
import type { QuiescenceState, ShiftHandoverRequest } from "./shift-handover.js";
import {
	isEndpointApiKind,
	type ModelCapabilityDescriptor,
	ShiftHandoverError,
} from "./shift-handover-matrix.js";
import type { FreezePlanLinkInput, ParameterCard } from "./ticket-schema.js";

export const PLAN_FREEZE_EVENT_TOPIC = "pi-bots:plan.freeze/v1";

export const PLAN_HUMAN_CONFIRM_EVENT_TOPIC = "pi-bots:plan.human-confirm/v1";

export interface HumanConfirmRequest {
	readonly action: "confirm_freeze" | "resolve_blocker";
	readonly planId: string;
	readonly ticketId: string;
	readonly requestedApprovedBy?: string;
	readonly card?: ParameterCard;
	readonly decision?: "resume" | "cancel";
	readonly summary?: string;
}

export interface HumanConfirmResult {
	readonly approved: boolean;
	readonly approvedBy?: string;
	readonly reason?: string;
}

export type HumanConfirmBridge = (
	request: HumanConfirmRequest,
) => Promise<HumanConfirmResult> | HumanConfirmResult;

type CallerCaps = {
	readonly id: string;
	readonly run: ReturnType<typeof getRuntimeState>["runContexts"] extends Map<string, infer V>
		? V | undefined
		: never;
	readonly exec: boolean;
	readonly egress: boolean;
};

export interface ResearchPlanCallerAccess {
	readonly runCtx: CallerCaps["run"];
	readonly caps: CallerCaps;
	readonly isReadOnly: boolean;
	readonly isChild: boolean;
	readonly isTainted: boolean;
	readonly callerBotId: string;
	readonly taintSources: readonly string[];
}

const READ_ONLY_ALLOWED_ACTIONS = new Set([
	"status",
	"claim",
	"submit_review",
	"ask_question",
	"read_board",
	"post_board",
	"update_member",
]);

const optionalTrimmed = (params: Record<string, unknown>, key: string): string | undefined =>
	typeof params[key] === "string" && params[key].trim() ? params[key].trim() : undefined;

const requireTrimmed = (params: Record<string, unknown>, key: string): string => {
	const value = optionalTrimmed(params, key);
	if (!value) throw new Error(`research_plan requires non-empty "${key}".`);
	return value;
};

export function resolveResearchPlanCallerAccess(ctx: ExtensionContext | undefined): ResearchPlanCallerAccess {
	const sessionId = ctx?.sessionManager?.getSessionId?.();
	const state = getRuntimeState();
	const runCtx = sessionId ? state.runContexts.get(sessionId) : undefined;
	const identity = sessionId ? state.sessionIdentities.get(sessionId) : undefined;
	const callerIdentity = runCtx ?? identity;
	const isChild = Boolean(runCtx || identity?.isChild);
	const rawCallerId = callerIdentity?.botId?.trim();
	const callerId = rawCallerId || (isChild ? "__child_unknown__" : "main");
	const rawCaps = callerIdentity?.bot?.capabilities;
	const baseCaps = sessionId ? botCapabilities(callerId, callerIdentity?.bot) : { exec: true, egress: true };
	const caps: CallerCaps = {
		id: sessionId ? callerId : "main",
		run: sessionId ? runCtx : undefined,
		exec: isChild ? baseCaps.exec && rawCaps?.exec === true : baseCaps.exec,
		egress: baseCaps.egress,
	};
	const callerBotId = runCtx?.botId?.trim() || caps.id;
	const rawSources = [...(runCtx?.taintSources ?? []), ...(identity?.taintSources ?? [])].filter(
		(src) => typeof src === "string" && src.trim().length > 0,
	);
	const isTainted = Boolean(runCtx?.tainted || identity?.tainted || rawSources.length > 0);
	const taintSources = isTainted
		? rawSources.length > 0
			? [...new Set(rawSources)]
			: [`session:${callerBotId}`]
		: [];
	return {
		runCtx,
		caps,
		isReadOnly: !caps.exec,
		isChild,
		isTainted,
		callerBotId,
		taintSources,
	};
}

export function toSessionTaint(access: ResearchPlanCallerAccess): SessionTaintInput | undefined {
	return access.isTainted ? { tainted: true, taintSources: access.taintSources } : undefined;
}

export function assertActionAllowedForCaller(access: ResearchPlanCallerAccess, action: string): void {
	if (access.isReadOnly && !READ_ONLY_ALLOWED_ACTIONS.has(action)) {
		throw new Error(`Blocked: read-only bot "${access.caps.id}" cannot mutate research_plan (${action}).`);
	}
	if (
		action === "create" ||
		action === "recover" ||
		action === "shift_handover" ||
		action === "spawn_member"
	) {
		if (access.isTainted) {
			throw new Error(`Blocked: tainted session cannot execute "${action}".`);
		}
		if (access.isChild) {
			throw new Error(`Blocked: child/subagent session cannot execute "${action}".`);
		}
	}
}

export function authorizeClaimInput(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	ticketId: string,
	params: Record<string, unknown>,
): { readonly claimerId: string; readonly attemptId: string } {
	if (!access.isChild && !access.isReadOnly && !access.isTainted) {
		return { claimerId: requireTrimmed(params, "claimerId"), attemptId: requireTrimmed(params, "attemptId") };
	}
	const existing = db.getTicket(planId, ticketId);
	if (!existing) throw new Error(`Ticket not found: ${planId}/${ticketId}`);
	if (access.isReadOnly && existing.kind !== "blind_review") {
		throw new Error(
			`Blocked: read-only bot "${access.callerBotId}" cannot claim ${existing.kind} ticket "${ticketId}".`,
		);
	}
	if (access.isChild || access.isReadOnly) {
		const requested = optionalTrimmed(params, "claimerId");
		if (requested && requested !== access.callerBotId) {
			throw new Error(`Blocked: session "${access.callerBotId}" cannot spoof claimerId "${requested}".`);
		}
		if (existing.botId && existing.botId !== access.callerBotId) {
			throw new Error(
				`Blocked: bot "${access.callerBotId}" cannot claim ticket "${ticketId}" assigned to "${existing.botId}".`,
			);
		}
	}
	if (access.isTainted && !existing.tainted && !existing.allowTainted) {
		throw new Error(
			`Blocked: tainted session "${access.callerBotId}" cannot claim untainted ticket "${ticketId}".`,
		);
	}
	const claimerId =
		access.isChild || access.isReadOnly ? access.callerBotId : requireTrimmed(params, "claimerId");
	const attemptId = access.isChild
		? (access.runCtx?.attemptId ?? access.runCtx?.runId ?? requireTrimmed(params, "attemptId"))
		: requireTrimmed(params, "attemptId");
	return { claimerId, attemptId };
}

export function authorizeOwnedTicketMutation(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	ticketId: string,
	action: "submit_artifact" | "submit_param_card",
): void {
	const existing = db.getTicket(planId, ticketId);
	if (!existing) throw new Error(`Ticket not found: ${planId}/${ticketId}`);
	assertTicketMutationAuthorized(access, db, planId, existing, action);
}

export function authorizeReviewInput(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	ticketId: string,
	verdict: "approve" | "request_changes",
	params: Record<string, unknown>,
): string {
	if (!access.isChild && !access.isReadOnly && !access.isTainted) {
		return requireTrimmed(params, "reviewerId");
	}
	const existing = db.getTicket(planId, ticketId);
	if (existing?.kind !== "blind_review") throw new Error(`Blind review not found: ${planId}/${ticketId}`);
	if (access.isChild || access.isReadOnly) {
		const requested = optionalTrimmed(params, "reviewerId");
		if (requested && requested !== access.callerBotId) {
			throw new Error(`Blocked: session "${access.callerBotId}" cannot spoof reviewerId "${requested}".`);
		}
		if (existing.claimedBy !== access.callerBotId) {
			throw new Error(
				`Blocked: session "${access.callerBotId}" cannot submit_review for "${ticketId}" claimed by "${existing.claimedBy ?? "unclaimed"}".`,
			);
		}
	}
	if (access.isTainted && verdict === "approve" && !existing.tainted) {
		throw new Error(
			`Blocked: tainted session "${access.callerBotId}" cannot approve untainted blind_review "${ticketId}".`,
		);
	}
	return access.isChild || access.isReadOnly ? access.callerBotId : requireTrimmed(params, "reviewerId");
}

export function authorizeQuestionInput(
	access: ResearchPlanCallerAccess,
	params: Record<string, unknown>,
): string {
	if (!access.isChild && !access.isReadOnly) return requireTrimmed(params, "reviewerId");
	const requested = optionalTrimmed(params, "reviewerId");
	if (requested && requested !== access.callerBotId) {
		throw new Error(`Blocked: session "${access.callerBotId}" cannot spoof reviewerId "${requested}".`);
	}
	return access.callerBotId;
}

function formatHumanConfirmPrompt(req: HumanConfirmRequest): { title: string; details: string } {
	if (req.action === "confirm_freeze" && req.card) {
		const paramsText = req.card.parameters
			.map((p) => `- ${p.name}=${JSON.stringify(p.selectedValue)} (${p.diffReasonCode})`)
			.join("\n");
		return {
			title: `Confirm freeze of parameter card "${req.card.cardId}"?`,
			details: `Plan: ${req.planId} | Ticket: ${req.ticketId} | Study: ${req.card.studyId} (${req.card.domain})\n${paramsText}`,
		};
	}
	return {
		title: `Confirm blocker resolution (${req.decision ?? "unknown"}) on "${req.ticketId}"?`,
		details: `Plan: ${req.planId} | Ticket: ${req.ticketId} | Decision: ${req.decision ?? ""}\nSummary: ${req.summary ?? ""}`,
	};
}

export async function authorizeHumanAction(
	pi: ExtensionAPI,
	ctx: ExtensionContext | undefined,
	confirmHuman: HumanConfirmBridge | undefined,
	access: ResearchPlanCallerAccess,
	req: HumanConfirmRequest,
): Promise<string | undefined> {
	if (access.isReadOnly) {
		throw new Error(`Blocked: read-only bot "${access.caps.id}" cannot execute "${req.action}".`);
	}
	if (access.isTainted) {
		throw new Error(`Blocked: tainted session cannot execute human-authority action "${req.action}".`);
	}
	if (access.isChild) {
		throw new Error(`Blocked: child/subagent session cannot execute human-authority action "${req.action}".`);
	}
	if (confirmHuman) {
		const decision = await confirmHuman(req);
		if (!decision?.approved) {
			throw new Error(decision?.reason ?? `Blocked: human confirmation declined for "${req.action}".`);
		}
		return decision.approvedBy?.trim() || req.requestedApprovedBy;
	}
	const hostReply = await requestSingle<HumanConfirmResult>(pi.events, PLAN_HUMAN_CONFIRM_EVENT_TOPIC, {
		...req,
	});
	if (hostReply.claimed) {
		if (hostReply.value?.approved === true) {
			return hostReply.value.approvedBy?.trim() || req.requestedApprovedBy;
		}
		throw new Error(hostReply.value?.reason ?? `Blocked: human confirmation declined for "${req.action}".`);
	}
	if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function") {
		throw new Error(
			`Blocked: "${req.action}" requires explicit human confirmation (no interactive UI or host handler available).`,
		);
	}
	const prompt = formatHumanConfirmPrompt(req);
	const confirmed = await ctx.ui.confirm(prompt.title, prompt.details);
	if (!confirmed) throw new Error(`Blocked: human declined "${req.action}" on ${req.ticketId}.`);
	return req.requestedApprovedBy;
}

function parseModelDescriptor(raw: unknown, label: string): ModelCapabilityDescriptor {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`shift_handover requires object "${label}".`);
	}
	const r = raw as Record<string, unknown>;
	const provider = typeof r.provider === "string" && r.provider.trim() ? r.provider.trim() : "";
	const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : "";
	if (!provider || !id || !isEndpointApiKind(r.api)) {
		throw new Error(`shift_handover "${label}" requires valid provider, api, and id.`);
	}
	const input = Array.isArray(r.input) ? r.input.filter((v): v is string => typeof v === "string") : [];
	const family = typeof r.family === "string" && r.family.trim() ? r.family.trim() : undefined;
	return { provider, api: r.api, id, ...(family ? { family } : {}), input };
}

function parseQuiescenceState(raw: unknown): QuiescenceState {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new ShiftHandoverError("SESSION_NOT_QUIESCENT", "shift_handover requires explicit sessionState.");
	}
	const r = raw as Record<string, unknown>;
	if (typeof r.isStreaming !== "boolean" || typeof r.pendingToolCalls !== "number") {
		throw new ShiftHandoverError(
			"SESSION_NOT_QUIESCENT",
			"sessionState requires boolean isStreaming and integer pendingToolCalls.",
		);
	}
	if (r.inFlightOperationIds !== undefined && !Array.isArray(r.inFlightOperationIds)) {
		throw new ShiftHandoverError(
			"SESSION_NOT_QUIESCENT",
			"sessionState.inFlightOperationIds must be an array.",
		);
	}
	if (r.toolCallIds !== undefined && !Array.isArray(r.toolCallIds)) {
		throw new Error("sessionState.toolCallIds must be an array.");
	}
	return {
		isStreaming: r.isStreaming,
		pendingToolCalls: r.pendingToolCalls,
		inFlightOperationIds: Array.isArray(r.inFlightOperationIds)
			? r.inFlightOperationIds.map(String)
			: undefined,
		toolCallIds: Array.isArray(r.toolCallIds)
			? r.toolCallIds.filter((v): v is string => typeof v === "string")
			: undefined,
	};
}

export function parseShiftHandoverToolParams(
	params: Record<string, unknown>,
	access: ResearchPlanCallerAccess,
): Omit<ShiftHandoverRequest, "db" | "planId" | "now"> {
	const ticketId = requireTrimmed(params, "ticketId");
	const sessionState = parseQuiescenceState(params.sessionState);
	const auditedSummary =
		typeof params.auditedSummary === "string"
			? params.auditedSummary
			: typeof params.summary === "string"
				? params.summary
				: "";
	const baseTaint = toSessionTaint(access);
	const requestedTainted = typeof params.requestedTainted === "boolean" ? params.requestedTainted : undefined;
	const sessionTaint =
		baseTaint || requestedTainted !== undefined ? { ...baseTaint, requestedTainted } : undefined;
	return {
		ticketId,
		fromModel: parseModelDescriptor(params.fromModel, "fromModel"),
		toModel: parseModelDescriptor(params.toModel, "toModel"),
		sessionState,
		auditedSummary,
		sessionTaint,
	};
}

export function buildEventFreezeBridge(pi: ExtensionAPI): FreezePlanBridge {
	return async (card, context) => {
		const reply = await requestSingle<FreezePlanLinkInput | { readonly ok: false; readonly error?: string }>(
			pi.events,
			PLAN_FREEZE_EVENT_TOPIC,
			{
				planId: context.planId,
				ticketId: context.ticketId,
				approvedBy: context.approvedBy,
				card,
			},
		);
		if (!reply.claimed || !reply.value) {
			throw new Error(
				`Plan freeze failed: no listener claimed "${PLAN_FREEZE_EVENT_TOPIC}" to persist the frozen analysis plan to disk.`,
			);
		}
		if ("ok" in reply.value && reply.value.ok === false) {
			throw new Error(reply.value.error || "Plan freeze listener rejected the freeze request.");
		}
		if (
			!("planPath" in reply.value) ||
			typeof reply.value.planPath !== "string" ||
			!reply.value.planPath.trim() ||
			typeof reply.value.planSha256 !== "string" ||
			!reply.value.planSha256.trim()
		) {
			throw new Error(`Plan freeze listener on "${PLAN_FREEZE_EVENT_TOPIC}" returned an invalid payload.`);
		}
		return reply.value;
	};
}
