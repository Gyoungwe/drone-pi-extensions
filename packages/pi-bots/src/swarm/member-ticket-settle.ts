import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import type { PlanDb, PlanDbTx } from "./plan-db.js";
import {
	advanceFrontierTx,
	computeMonotonicTaint,
	mergeTicketTaint,
	putTicket,
	type SessionTaintInput,
} from "./scheduler-ops.js";
import {
	findActiveBlindTicketsFor,
	isTerminalMemberStatus,
	isTicketUnrevealedBlind,
	normalizeKey,
	type ResearchSwarmMemberSnapshot,
	sanitizeSwarmField,
} from "./swarm-board-schema.js";
import { assertTicketTransition, type ResearchTicket } from "./ticket-schema.js";
import { type ResearchPlanCallerAccess, toSessionTaint } from "./tool-auth.js";

export const MIN_TOKEN_ROOT_BUDGET_LIMIT = 1000;

export function normalizePlanRootBudgetLimit(
	requested: number | undefined,
	defaultMaxTokens: number,
): { readonly limit: number; readonly adjustedFrom?: number; readonly note: string } {
	if (requested === undefined || requested <= 0 || requested >= MIN_TOKEN_ROOT_BUDGET_LIMIT) {
		return { limit: requested ?? defaultMaxTokens, note: "" };
	}
	const note = ` Adjusted rootBudgetLimit from ${requested} (<${MIN_TOKEN_ROOT_BUDGET_LIMIT}) to ${defaultMaxTokens} tokens (unit is tokens; 0 = unlimited).`;
	return { limit: defaultMaxTokens, adjustedFrom: requested, note };
}

export interface SettleEphemeralTicketInput {
	readonly planId: string;
	readonly memberId: string;
	readonly ticketId?: string;
	readonly summary?: string;
	readonly sessionTaint?: SessionTaintInput;
	readonly now: string;
}

export interface SettleTicketOutcome {
	readonly settledTicketIds: string[];
	readonly advancedTicketIds: string[];
	readonly planCompleted: boolean;
}

export interface PlanTerminalReconcileResult extends SettleTicketOutcome {
	readonly applicable: boolean;
	readonly unboundRemainingTicketIds: string[];
}

const EMPTY_SETTLE: SettleTicketOutcome = {
	settledTicketIds: [],
	advancedTicketIds: [],
	planCompleted: false,
};
const NOT_APPLICABLE: PlanTerminalReconcileResult = {
	...EMPTY_SETTLE,
	applicable: false,
	unboundRemainingTicketIds: [],
};
const SETTLEABLE_STATUSES = new Set(["ready", "claimed", "running", "pending"]);
const BLOCKING_STATUSES = new Set(["claimed", "running", "parked", "blocked"]);

function isAutoSettleableTask(t: ResearchTicket, memberId: string, all: readonly ResearchTicket[]): boolean {
	if (t.kind !== "task" || isTicketUnrevealedBlind(t) || !SETTLEABLE_STATUSES.has(t.status)) return false;
	if (all.some((x) => x.kind === "blocker" && x.status === "blocked" && x.parentTicketId === t.ticketId))
		return false;
	const held = t.status === "claimed" || t.status === "running";
	return !(held && t.claimedBy && normalizeKey(t.claimedBy) !== normalizeKey(memberId));
}

function findDoneMember(
	members: readonly ResearchSwarmMemberSnapshot[],
	t: ResearchTicket,
	all: readonly ResearchTicket[],
): ResearchSwarmMemberSnapshot | undefined {
	return members.find(
		(m) =>
			m.status === "done" &&
			m.currentTicketId === t.ticketId &&
			!findActiveBlindTicketsFor(all, m.memberId).length &&
			(!t.claimedBy || normalizeKey(t.claimedBy) === normalizeKey(m.memberId)),
	);
}

type DepPlanCtx = {
	readonly byId: ReadonlyMap<string, ResearchTicket>;
	readonly all: readonly ResearchTicket[];
	readonly members: readonly ResearchSwarmMemberSnapshot[];
	readonly visiting: Set<string>;
	readonly planned: Map<string, ResearchSwarmMemberSnapshot>;
};

/** Dry-run check ensuring all deps of a `pending` task are done or safely settleable by `done` members. */
function planPendingDeps(ticket: ResearchTicket, ctx: DepPlanCtx): boolean {
	if (ctx.visiting.has(ticket.ticketId)) return false;
	ctx.visiting.add(ticket.ticketId);
	for (const depId of ticket.deps) {
		const dep = ctx.byId.get(depId);
		if (!dep) return false;
		if (dep.status === "done") {
			if (dep.kind === "param_card" && !dep.frozenPlanRef) return false;
			if (dep.kind === "blind_review" && dep.blindVisibility !== "revealed") return false;
			continue;
		}
		if (ctx.planned.has(dep.ticketId)) continue;
		const owner = findDoneMember(ctx.members, dep, ctx.all);
		if (!owner || !isAutoSettleableTask(dep, owner.memberId, ctx.all)) return false;
		if (dep.status === "pending" && !planPendingDeps(dep, ctx)) return false;
		ctx.planned.set(dep.ticketId, owner);
	}
	ctx.visiting.delete(ticket.ticketId);
	return true;
}

function findMemberTicketSummary(
	tx: PlanDbTx,
	planId: string,
	member: Pick<ResearchSwarmMemberSnapshot, "memberId" | "roleSummary">,
	ticketId: string,
): string {
	const posts = tx.listBoardPosts(planId, { includeIsolated: false });
	const match = [...posts]
		.reverse()
		.find((p) => p.authorId === member.memberId && p.ticketId === ticketId && p.text.trim());
	return match?.text ?? (member.roleSummary || `Completed by @${member.memberId}`);
}

function assertPathToDone(status: ResearchTicket["status"], ticketId: string): void {
	const steps: ResearchTicket["status"][] =
		status === "ready"
			? ["ready", "claimed", "running", "done"]
			: status === "claimed"
				? ["claimed", "running", "done"]
				: [status, "done"];
	for (let i = 0; i < steps.length - 1; i += 1) {
		const from = steps[i];
		const to = steps[i + 1];
		if (from && to) assertTicketTransition(from, to, ticketId);
	}
}

function completeAutoTaskTx(
	tx: PlanDbTx,
	args: Required<Pick<SettleEphemeralTicketInput, "planId" | "memberId" | "ticketId" | "now">> &
		Pick<SettleEphemeralTicketInput, "summary" | "sessionTaint">,
): boolean {
	const cur = tx.getTicket(args.planId, args.ticketId);
	if (!cur || cur.status === "done") return false;
	let working = cur;
	if (working.status === "pending") {
		const deps = working.deps.flatMap((id) => {
			const d = tx.getTicket(args.planId, id);
			return d ? [d] : [];
		});
		assertTicketTransition("pending", "ready", working.ticketId);
		working = putTicket(tx, working, { status: "ready", ...computeMonotonicTaint(working, deps) }, args.now);
	}
	assertPathToDone(working.status, working.ticketId);
	const cleaned = args.summary?.trim() ? sanitizeSwarmField(args.summary, 512, true) : "";
	const summary = cleaned || working.summary || `Completed by @${args.memberId}`;
	const digest = {
		path: `handoffs/${working.ticketId}.json`.slice(0, 1024),
		sha256: sha256Hex(`${args.planId}:${working.ticketId}:${args.memberId}:${summary}`),
	};
	const artifactDigests = working.artifactDigests.length ? working.artifactDigests : [digest];
	const taint = mergeTicketTaint(working, args.sessionTaint);
	putTicket(
		tx,
		working,
		{ ...taint, status: "done", claimedBy: working.claimedBy ?? args.memberId, summary, artifactDigests },
		args.now,
	);
	return true;
}

/** Settles a member's `task` ticket to `done` and advances the frontier without bypassing review/freeze/blocker gates. */
export function settleEphemeralTicketDoneTx(
	tx: PlanDbTx,
	input: SettleEphemeralTicketInput,
): SettleTicketOutcome {
	const ticketId = input.ticketId?.trim();
	if (!ticketId || !tx.getPlan(input.planId)) return EMPTY_SETTLE;
	const target = tx.getTicket(input.planId, ticketId);
	if (!target) return EMPTY_SETTLE;
	const all = tx.listTickets(input.planId);
	if (!isAutoSettleableTask(target, input.memberId, all)) return EMPTY_SETTLE;

	const settledTicketIds: string[] = [];
	if (target.status === "pending") {
		const planned = new Map<string, ResearchSwarmMemberSnapshot>();
		const ctx: DepPlanCtx = {
			byId: new Map(all.map((t) => [t.ticketId, t])),
			all,
			members: tx.listMembers(input.planId),
			visiting: new Set(),
			planned,
		};
		if (!planPendingDeps(target, ctx)) return EMPTY_SETTLE;
		for (const [depId, owner] of planned) {
			const summary = findMemberTicketSummary(tx, input.planId, owner, depId);
			const depArgs = {
				planId: input.planId,
				ticketId: depId,
				memberId: owner.memberId,
				summary,
				now: input.now,
			};
			if (completeAutoTaskTx(tx, depArgs)) settledTicketIds.push(depId);
		}
	}
	if (completeAutoTaskTx(tx, { ...input, ticketId: target.ticketId })) settledTicketIds.push(target.ticketId);
	if (settledTicketIds.length === 0) return EMPTY_SETTLE;
	const { advanced, plan } = advanceFrontierTx(tx, input.planId, input.now);
	return {
		settledTicketIds,
		advancedTicketIds: advanced.map((t) => t.ticketId),
		planCompleted: plan.status === "completed",
	};
}

function findUnboundOpenTicketIds(
	tx: PlanDbTx,
	planId: string,
	members: readonly ResearchSwarmMemberSnapshot[],
): string[] {
	const bound = new Set(members.map((m) => m.currentTicketId).filter((id): id is string => Boolean(id)));
	const open = (t: ResearchTicket) =>
		(t.status === "ready" || t.status === "pending") && !isTicketUnrevealedBlind(t) && !bound.has(t.ticketId);
	return tx
		.listTickets(planId)
		.filter(open)
		.map((t) => t.ticketId);
}

/** Reconciles an active plan whose members are all terminal and which has no in-flight/blocked tickets. */
export function reconcilePlanTerminalStateTx(
	tx: PlanDbTx,
	planId: string,
	now: string,
): PlanTerminalReconcileResult {
	const plan = tx.getPlan(planId);
	if (plan?.status !== "active") return NOT_APPLICABLE;
	const members = tx.listMembers(planId);
	if (!members.length || !members.every((m) => isTerminalMemberStatus(m.status))) return NOT_APPLICABLE;
	if (tx.listTickets(planId).some((t) => BLOCKING_STATUSES.has(t.status))) return NOT_APPLICABLE;
	const settled = new Set<string>();
	const advanced = new Set<string>();
	const doneMembers = members.filter((m) => m.status === "done" && Boolean(m.currentTicketId));
	for (let pass = 0; pass <= doneMembers.length; pass += 1) {
		const before = settled.size;
		for (const m of doneMembers) {
			const ticketId = m.currentTicketId;
			if (!ticketId) continue;
			const tickets = tx.listTickets(planId);
			const ticket = tickets.find((t) => t.ticketId === ticketId);
			if (!ticket || ticket.status === "done" || findActiveBlindTicketsFor(tickets, m.memberId).length)
				continue;
			const summary = findMemberTicketSummary(tx, planId, m, ticketId);
			applyOutcome(
				settleEphemeralTicketDoneTx(tx, { planId, memberId: m.memberId, ticketId, summary, now }),
				settled,
				advanced,
			);
		}
		if (settled.size === before) break;
	}
	const frontier = advanceFrontierTx(tx, planId, now);
	for (const t of frontier.advanced) advanced.add(t.ticketId);
	const unboundRemainingTicketIds =
		frontier.plan.status === "active" ? findUnboundOpenTicketIds(tx, planId, members) : [];
	return {
		applicable: true,
		settledTicketIds: [...settled],
		advancedTicketIds: [...advanced],
		planCompleted: frontier.plan.status === "completed",
		unboundRemainingTicketIds,
	};
}

function canUpdateMemberSettleTicket(
	access: ResearchPlanCallerAccess,
	tx: PlanDbTx,
	planId: string,
	ticketId: string,
): boolean {
	if (access.isReadOnly) return false;
	if (!access.isChild && !access.isTainted) return true;
	const ticket = tx.getTicket(planId, ticketId);
	if (!ticket) return false;
	if (access.isChild) {
		if (ticket.botId && ticket.botId !== access.callerBotId) return false;
		if (ticket.claimedBy && ticket.claimedBy !== access.callerBotId) return false;
	}
	return !(access.isTainted && !ticket.tainted);
}

function applyOutcome(res: SettleTicketOutcome, settled: Set<string>, advanced: Set<string>): boolean {
	for (const id of res.settledTicketIds) settled.add(id);
	for (const id of res.advancedTicketIds) advanced.add(id);
	return res.planCompleted;
}

export function persistMemberUpdateWithSettle(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	updated: ResearchSwarmMemberSnapshot,
	summary: string | undefined,
	nowIso: string,
): SettleTicketOutcome {
	return db.transaction((tx) => {
		tx.putMember(planId, updated);
		const settled = new Set<string>();
		const advanced = new Set<string>();
		let planCompleted = false;
		const tid = updated.currentTicketId;
		if (updated.status === "done" && tid && canUpdateMemberSettleTicket(access, tx, planId, tid)) {
			const res = settleEphemeralTicketDoneTx(tx, {
				planId,
				memberId: updated.memberId,
				ticketId: tid,
				summary: summary ?? updated.roleSummary,
				sessionTaint: toSessionTaint(access),
				now: nowIso,
			});
			planCompleted = applyOutcome(res, settled, advanced);
		}
		if (
			isTerminalMemberStatus(updated.status) &&
			!access.isReadOnly &&
			!access.isChild &&
			!access.isTainted
		) {
			const rec = reconcilePlanTerminalStateTx(tx, planId, nowIso);
			planCompleted = applyOutcome(rec, settled, advanced) || planCompleted;
		}
		return { settledTicketIds: [...settled], advancedTicketIds: [...advanced], planCompleted };
	});
}

export function formatUnboundRemainingHint(unboundTicketIds: readonly string[]): string {
	return unboundTicketIds.length
		? ` All swarm members have finished, but unbound ready/pending ticket(s) remain (${unboundTicketIds.join(", ")}); settle or close them to complete the plan.`
		: "";
}
