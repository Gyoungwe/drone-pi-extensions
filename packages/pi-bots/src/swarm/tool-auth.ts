import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { requestSingle } from "../events.js";
import { caller } from "../runtime/dispatch-access.js";
import { getRuntimeState } from "../runtime/state.js";
import type { ParameterCard } from "./ticket-schema.js";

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

export interface ResearchPlanCallerAccess {
	readonly runCtx: ReturnType<typeof getRuntimeState>["runContexts"] extends Map<string, infer V>
		? V | undefined
		: never;
	readonly caps: ReturnType<typeof caller>;
	readonly isReadOnly: boolean;
	readonly isChild: boolean;
	readonly isTainted: boolean;
}

export function resolveResearchPlanCallerAccess(ctx: ExtensionContext | undefined): ResearchPlanCallerAccess {
	const sessionId = ctx?.sessionManager?.getSessionId?.();
	const state = getRuntimeState();
	const runCtx = sessionId ? state.runContexts.get(sessionId) : undefined;
	const identity = sessionId ? state.sessionIdentities.get(sessionId) : undefined;
	const caps = sessionId ? caller(sessionId) : { id: "main", run: undefined, exec: true, egress: true };
	return {
		runCtx,
		caps,
		isReadOnly: !caps.exec || !caps.egress,
		isChild: Boolean(runCtx || identity?.isChild),
		isTainted: Boolean(runCtx?.tainted || (runCtx?.taintSources?.length ?? 0) > 0),
	};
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
