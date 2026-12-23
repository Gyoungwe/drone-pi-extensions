import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { resolveEffectiveRunBudget } from "../runtime/budget-guard.js";
import { PI_BOTS_NAMESPACE } from "../tools/meta.js";
import type { DeliveryTelemetry } from "./delivery.js";
import { retryPendingMemberFinishes } from "./member-finish-retry.js";
import { reconcileStaleWorkingMembers } from "./member-reconcile.js";
import { formatUnboundRemainingHint, reconcilePlanTerminalStateTx } from "./member-ticket-settle.js";
import { openPlanDb, type PlanDb } from "./plan-db.js";
import {
	type CreatePlanTicketInput,
	type DeliverySink,
	type FreezePlanBridge,
	ResearchPlanScheduler,
} from "./scheduler.js";
import {
	postMilestoneForOutcome,
	runSwarmBoardAction,
	SWARM_BOARD_ACTIONS,
	type SwarmBoardAction,
} from "./swarm-board-actions.js";
import {
	normalizePlanRootBudgetLimit,
	parseOptionalNonNegativeNumber,
	RESEARCH_PLAN_ACTIONS,
	RESEARCH_PLAN_PARAMETERS,
	type ResearchPlanAction,
} from "./swarm-board-schema.js";
import { type ArtifactDigest, validateParameterCard } from "./ticket-schema.js";
import {
	assertActionAllowedForCaller,
	authorizeClaimInput,
	authorizeHumanAction,
	authorizeOwnedTicketMutation,
	authorizeQuestionInput,
	authorizeReviewInput,
	buildEventFreezeBridge,
	type HumanConfirmBridge,
	type HumanConfirmRequest,
	type HumanConfirmResult,
	PLAN_FREEZE_EVENT_TOPIC,
	PLAN_HUMAN_CONFIRM_EVENT_TOPIC,
	parseShiftHandoverToolParams,
	type ResearchPlanCallerAccess,
	resolveResearchPlanCallerAccess,
	toSessionTaint,
} from "./tool-auth.js";

export const RESEARCH_PLAN_TOOL_NAME = "research_plan";
export {
	type HumanConfirmBridge,
	type HumanConfirmRequest,
	type HumanConfirmResult,
	PLAN_FREEZE_EVENT_TOPIC,
	PLAN_HUMAN_CONFIRM_EVENT_TOPIC,
};

const isBoardAction = (action: ResearchPlanAction): action is SwarmBoardAction =>
	(SWARM_BOARD_ACTIONS as readonly string[]).includes(action);

export interface ResearchPlanToolOptions {
	readonly db?: PlanDb;
	readonly agentDir?: string;
	readonly projectDir?: string;
	readonly freezePlan?: FreezePlanBridge;
	readonly confirmHuman?: HumanConfirmBridge;
	readonly deliver?: DeliverySink;
	readonly telemetry?: DeliveryTelemetry;
	readonly now?: () => number;
}

const requireString = (params: Record<string, unknown>, key: string): string => {
	const value = params[key];
	if (typeof value !== "string" || !value.trim())
		throw new Error(`research_plan requires non-empty "${key}".`);
	return value.trim();
};

const optionalString = (params: Record<string, unknown>, key: string): string | undefined =>
	typeof params[key] === "string" && params[key].trim() ? params[key].trim() : undefined;

const optionalNumber = (params: Record<string, unknown>, key: string): number | undefined =>
	typeof params[key] === "number" && Number.isFinite(params[key]) ? params[key] : undefined;

async function runConfirmFreezeAction(
	pi: ExtensionAPI,
	ctx: ExtensionContext | undefined,
	options: ResearchPlanToolOptions,
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	scheduler: ResearchPlanScheduler,
	planId: string,
	ticketId: string,
	params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
	const requestedApprovedBy = requireString(params, "approvedBy");
	const existing = db.getTicket(planId, ticketId);
	if (existing?.kind !== "param_card" || existing.status !== "parked") {
		throw new Error(`Parameter card ${ticketId} must be parked before freeze.`);
	}
	const validated = validateParameterCard(params.card ?? existing.pendingParamCard);
	if (!validated.ok) throw new Error(validated.error);
	const confirmedApprover =
		(await authorizeHumanAction(pi, ctx, options.confirmHuman, access, {
			action: "confirm_freeze",
			planId,
			ticketId,
			requestedApprovedBy,
			card: validated.card,
		})) ?? requestedApprovedBy;
	const result = await scheduler.confirmFreezePlan(planId, ticketId, confirmedApprover, validated.card);
	const text = `Frozen plan ${result.carrier.planId} (${result.carrier.planSha256.slice(0, 12)}) propagated to ${result.updatedDownstreamIds.length} downstream ticket(s).`;
	return { text, details: { v: 1, action: "confirm_freeze", ...result } };
}

async function runLifecycleAction(
	pi: ExtensionAPI,
	ctx: ExtensionContext | undefined,
	options: ResearchPlanToolOptions,
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	scheduler: ResearchPlanScheduler,
	action: "create" | "status" | "claim" | "submit_param_card" | "confirm_freeze",
	planId: string,
	params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
	if (action === "create") {
		const tickets = Array.isArray(params.tickets) ? (params.tickets as CreatePlanTicketInput[]) : [];
		const budget = normalizePlanRootBudgetLimit(
			params.rootBudgetLimit,
			resolveEffectiveRunBudget().maxTokens,
		);
		const snapshot = scheduler.createPlan({
			planId,
			swarmId: optionalString(params, "swarmId") ?? planId,
			title: requireString(params, "title"),
			rootBudgetLimit: budget.limit,
			tickets,
		});
		const adjusted =
			budget.adjustedFrom !== undefined
				? { rootBudgetLimitAdjusted: { requested: budget.adjustedFrom, effective: budget.limit } }
				: {};
		const text = `Created research plan ${planId} (${snapshot.tickets.length} tickets, ready=${snapshot.readyTicketIds.length}).${budget.note}`;
		return { text, details: { v: 1, action, snapshot, ...adjusted } };
	}
	if (action === "status") {
		let unbound: string[] = [];
		if (!access.isReadOnly && !access.isChild && !access.isTainted) {
			reconcileStaleWorkingMembers(db, planId, options.agentDir);
			const nowIso = new Date((options.now ?? Date.now)()).toISOString();
			unbound = db.transaction((tx) =>
				reconcilePlanTerminalStateTx(tx, planId, nowIso),
			).unboundRemainingTicketIds;
		}
		const viewerId =
			access.isChild || access.isReadOnly ? access.callerBotId : optionalString(params, "viewerId");
		const snapshot = scheduler.getPlanStatus(planId, viewerId);
		const text = `Plan ${planId} [${snapshot.plan.status}]: done=${snapshot.doneTicketIds.length}/${snapshot.tickets.length}, ready=${snapshot.readyTicketIds.length}, blocked=${snapshot.blockedTicketIds.length}.${formatUnboundRemainingHint(unbound)}`;
		return {
			text,
			details: { v: 1, action, snapshot, ...(unbound.length ? { unboundRemainingTicketIds: unbound } : {}) },
		};
	}
	const ticketId = requireString(params, "ticketId");
	if (action === "claim") {
		const { claimerId, attemptId } = authorizeClaimInput(access, db, planId, ticketId, params);
		const reserve = parseOptionalNonNegativeNumber(params.reserveBudget, "reserveBudget") ?? 0;
		const ticket = scheduler.claimTicket(planId, ticketId, claimerId, attemptId, reserve);
		return {
			text: `Claimed ticket ${ticket.ticketId} by ${ticket.claimedBy}.`,
			details: { v: 1, action, ticket },
		};
	}
	if (action === "submit_param_card") {
		authorizeOwnedTicketMutation(access, db, planId, ticketId, "submit_param_card");
		const ticket = scheduler.submitParamCard(planId, ticketId, params.card, toSessionTaint(access));
		const text = `Submitted parameter card on ${ticketId}; awaiting human freeze confirmation.`;
		return { text, details: { v: 1, action, ticket } };
	}
	return runConfirmFreezeAction(pi, ctx, options, access, db, scheduler, planId, ticketId, params);
}

async function runResolveBlockerAction(
	pi: ExtensionAPI,
	ctx: ExtensionContext | undefined,
	options: ResearchPlanToolOptions,
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	scheduler: ResearchPlanScheduler,
	planId: string,
	params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
	const decision = params.decision === "resume" || params.decision === "cancel" ? params.decision : undefined;
	if (!decision) throw new Error('resolve_blocker requires decision ("resume" | "cancel").');
	const ticketId = requireString(params, "ticketId");
	const summary = requireString(params, "summary");
	const blocker = db.getTicket(planId, ticketId);
	if (blocker?.kind !== "blocker" || blocker.status !== "blocked") {
		throw new Error(`Blocker ${ticketId} is not active in plan ${planId}.`);
	}
	await authorizeHumanAction(pi, ctx, options.confirmHuman, access, {
		action: "resolve_blocker",
		planId,
		ticketId,
		decision,
		summary,
	});
	const result = await scheduler.resolveBlocker(planId, ticketId, decision, summary);
	const text = `Resolved blocker ${result.ticket.ticketId} with decision=${decision}.`;
	return { text, details: { v: 1, action: "resolve_blocker", ...result } };
}

async function runSubmitArtifactAction(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	scheduler: ResearchPlanScheduler,
	planId: string,
	params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
	const ticketId = requireString(params, "ticketId");
	authorizeOwnedTicketMutation(access, db, planId, ticketId, "submit_artifact");
	const artifacts = Array.isArray(params.artifacts) ? (params.artifacts as ArtifactDigest[]) : [];
	const result = await scheduler.submitArtifact(planId, ticketId, artifacts, {
		summary: optionalString(params, "summary"),
		budgetReserved: optionalNumber(params, "budgetReserved"),
		budgetActual: optionalNumber(params, "budgetActual"),
		autoCreateBlindReview: params.autoCreateBlindReview === true,
		reviewerBotId: optionalString(params, "reviewerBotId"),
		sessionTaint: toSessionTaint(access),
	});
	const text = `Submitted ${artifacts.length} artifact(s) for ${result.ticket.ticketId}; advanced=${result.dispatch.advancedTicketIds.length}.`;
	return { text, details: { v: 1, action: "submit_artifact", ...result } };
}

async function runSubmitReviewAction(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	scheduler: ResearchPlanScheduler,
	planId: string,
	params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
	const verdict =
		params.verdict === "approve" || params.verdict === "request_changes" ? params.verdict : undefined;
	if (!verdict) throw new Error('submit_review requires verdict ("approve" | "request_changes").');
	const ticketId = requireString(params, "ticketId");
	const reviewerId = authorizeReviewInput(access, db, planId, ticketId, verdict, params);
	const artifacts = Array.isArray(params.artifacts) ? (params.artifacts as ArtifactDigest[]) : [];
	const result = await scheduler.submitReview(
		planId,
		ticketId,
		reviewerId,
		verdict,
		requireString(params, "summary"),
		artifacts,
		toSessionTaint(access),
	);
	const text = `Submitted ${verdict} review on ${result.reviewTicket.ticketId}.`;
	return { text, details: { v: 1, action: "submit_review", ...result } };
}

async function runExecutionAction(
	pi: ExtensionAPI,
	ctx: ExtensionContext | undefined,
	options: ResearchPlanToolOptions,
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	scheduler: ResearchPlanScheduler,
	action:
		| "submit_artifact"
		| "ask_question"
		| "submit_review"
		| "resolve_blocker"
		| "recover"
		| "shift_handover",
	planId: string,
	params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
	if (action === "submit_artifact") {
		return runSubmitArtifactAction(access, db, scheduler, planId, params);
	}
	if (action === "ask_question") {
		const reviewerId = authorizeQuestionInput(access, params);
		const result = await scheduler.askQuestion(
			planId,
			requireString(params, "ticketId"),
			reviewerId,
			requireString(params, "summary"),
			toSessionTaint(access),
		);
		return {
			text: result.escalatedToBlocker
				? `Rework limit reached on ${result.targetTicket.ticketId}; escalated to blocker ${result.createdTicket.ticketId}.`
				: `Opened review question ${result.createdTicket.ticketId} (round ${result.reworkRound}).`,
			details: { v: 1, action, ...result },
		};
	}
	if (action === "submit_review") {
		return runSubmitReviewAction(access, db, scheduler, planId, params);
	}
	if (action === "resolve_blocker") {
		return runResolveBlockerAction(pi, ctx, options, access, db, scheduler, planId, params);
	}
	if (action === "shift_handover") {
		const res = scheduler.shiftHandover(planId, parseShiftHandoverToolParams(params, access));
		const text = `Shift handover gen=${res.shiftGeneration} for ${res.ticket.ticketId} (${res.brief.fromModel.api} -> ${res.brief.toModel.api}).`;
		return { text, details: { v: 1, action, ...res } };
	}
	const result = await scheduler.recover(planId, optionalString(params, "viewerId"));
	return {
		text: `Recovered plan ${planId}: reset ${result.recoveredTicketIds.length} in-flight ticket(s) to ready.`,
		details: { v: 1, action, ...result },
	};
}

async function runAction(
	pi: ExtensionAPI,
	ctx: ExtensionContext | undefined,
	options: ResearchPlanToolOptions,
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	scheduler: ResearchPlanScheduler,
	action: ResearchPlanAction,
	params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
	assertActionAllowedForCaller(access, action);
	const planId = requireString(params, "planId");
	const nowMs = (options.now ?? Date.now)();
	if (isBoardAction(action)) {
		return runSwarmBoardAction(access, db, action, planId, params, nowMs);
	}
	const outcome =
		action === "create" ||
		action === "status" ||
		action === "claim" ||
		action === "submit_param_card" ||
		action === "confirm_freeze"
			? await runLifecycleAction(pi, ctx, options, access, db, scheduler, action, planId, params)
			: await runExecutionAction(pi, ctx, options, access, db, scheduler, action, planId, params);
	try {
		postMilestoneForOutcome({ db, planId, action, access, ...outcome, nowMs });
	} catch (error) {
		// The ledger action already committed; reporting failure would invite a non-idempotent retry.
		outcome.details.boardPostError = errorMessage(error);
	}
	return outcome;
}

export function makeResearchPlanTool(
	pi: ExtensionAPI,
	options: ResearchPlanToolOptions = {},
): ToolDefinition {
	const freezeBridge = options.freezePlan ?? buildEventFreezeBridge(pi);
	return {
		name: RESEARCH_PLAN_TOOL_NAME,
		label: "Bots · research plan",
		description:
			"Deterministic bounded-DAG research ledger & swarm board (create, status, claim, submit_param_card, confirm_freeze, submit_artifact, ask_question, submit_review, resolve_blocker, recover, shift_handover, spawn_member, update_member, post_board, read_board).（确定性科研工单账本与蜂群交互看板）",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: RESEARCH_PLAN_PARAMETERS,
		execute: async (_id, rawParams, _signal, _onUpdate, ctx) => {
			const params = (rawParams ?? {}) as Record<string, unknown>;
			const action = params.action as ResearchPlanAction;
			if (!RESEARCH_PLAN_ACTIONS.includes(action)) {
				throw new Error(`Unsupported research_plan action: ${String(params.action)}`);
			}
			const access = resolveResearchPlanCallerAccess(ctx);
			assertActionAllowedForCaller(access, action);
			const memberSyncErrors = retryPendingMemberFinishes();
			const ownedDb = options.db ? undefined : openPlanDb({ agentDir: options.agentDir });
			const db = options.db ?? ownedDb;
			if (!db) throw new Error("Failed to open research plan ledger database.");
			try {
				const scheduler = new ResearchPlanScheduler({
					db,
					projectDir: options.projectDir ?? ctx?.cwd,
					freezePlan: freezeBridge,
					deliver: options.deliver,
					telemetry: options.telemetry,
					now: options.now,
				});
				const outcome = await runAction(pi, ctx, options, access, db, scheduler, action, params);
				if (memberSyncErrors.length === 0) {
					return { content: [{ type: "text", text: outcome.text }], details: outcome.details };
				}
				const text = `${outcome.text}\n\nDeferred member sync still failing (retried next call):\n${memberSyncErrors.join("\n")}`;
				return { content: [{ type: "text", text }], details: { ...outcome.details, memberSyncErrors } };
			} finally {
				ownedDb?.close();
			}
		},
	};
}
