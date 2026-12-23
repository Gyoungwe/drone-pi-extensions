import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { settleBudgetTx } from "./claims.js";
import type { PlanDbTx } from "./plan-db.js";
import {
	advanceFrontierTx,
	computeMonotonicTaint,
	mergeTicketTaint,
	putTicket,
	type SessionTaintInput,
	validArtifacts,
} from "./scheduler-ops.js";
import {
	findActiveBlindTicketsFor,
	isTerminalMemberStatus,
	isTicketUnrevealedBlind,
	MIN_TOKEN_ROOT_BUDGET_LIMIT,
	normalizeKey,
	normalizePlanRootBudgetLimit,
	type ResearchSwarmMemberSnapshot,
	sanitizeSwarmField,
} from "./swarm-board-schema.js";
import { type ArtifactDigest, assertTicketTransition, type ResearchTicket } from "./ticket-schema.js";

export { MIN_TOKEN_ROOT_BUDGET_LIMIT, normalizePlanRootBudgetLimit };

type TaintLike = { readonly tainted?: boolean; readonly taintSources?: readonly string[] } | undefined;

export function mergeSessionTaint(...sources: readonly TaintLike[]): SessionTaintInput | undefined {
	let tainted = false;
	const merged = new Set<string>();
	for (const source of sources) {
		if (!source) continue;
		const clean = source.taintSources?.filter((s) => typeof s === "string" && s.trim().length > 0) ?? [];
		if (source.tainted || clean.length > 0) {
			tainted = true;
			for (const s of clean) merged.add(s);
		}
	}
	if (!tainted) return undefined;
	return { tainted: true, taintSources: [...merged].slice(0, 128) };
}

export const extractSessionTaint = (source: TaintLike): SessionTaintInput | undefined =>
	mergeSessionTaint(source);

export interface SettleEphemeralTicketInput {
	readonly planId: string;
	readonly memberId: string;
	readonly presetBotId?: string;
	readonly ticketId?: string;
	readonly summary?: string;
	readonly handoffId?: string;
	readonly artifactDigests?: readonly ArtifactDigest[];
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

const hasActiveBlocker = (ticketId: string, all: readonly ResearchTicket[]): boolean =>
	all.some((x) => x.kind === "blocker" && x.status === "blocked" && x.parentTicketId === ticketId);

const matchesMemberId = (val: string | undefined, memberId: string, presetBotId?: string): boolean =>
	!val ||
	normalizeKey(val) === normalizeKey(memberId) ||
	Boolean(presetBotId && normalizeKey(val) === normalizeKey(presetBotId));

const hasAnyBlind = (all: readonly ResearchTicket[], id: string, preset?: string): boolean =>
	findActiveBlindTicketsFor(all, id).length > 0 ||
	Boolean(preset && findActiveBlindTicketsFor(all, preset).length > 0);

function isAutoSettleableTask(
	t: ResearchTicket,
	memberId: string,
	all: readonly ResearchTicket[],
	presetBotId?: string,
): boolean {
	if (t.kind !== "task" || isTicketUnrevealedBlind(t) || !SETTLEABLE_STATUSES.has(t.status)) return false;
	if (hasAnyBlind(all, memberId, presetBotId) || hasActiveBlocker(t.ticketId, all)) return false;
	return (
		matchesMemberId(t.botId, memberId, presetBotId) && matchesMemberId(t.claimedBy, memberId, presetBotId)
	);
}

const findDoneMember = (
	members: readonly ResearchSwarmMemberSnapshot[],
	t: ResearchTicket,
	all: readonly ResearchTicket[],
): ResearchSwarmMemberSnapshot | undefined =>
	members.find(
		(m) =>
			m.status === "done" &&
			!m.autoSettleBlocked &&
			m.currentTicketId === t.ticketId &&
			isAutoSettleableTask(t, m.memberId, all, m.presetBotId),
	);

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
			if (!validArtifacts(dep.artifactDigests) || hasActiveBlocker(dep.ticketId, ctx.all)) return false;
			if (dep.kind === "param_card" && !dep.frozenPlanRef) return false;
			if (dep.kind === "blind_review" && dep.blindVisibility !== "revealed") return false;
			continue;
		}
		if (ctx.planned.has(dep.ticketId)) continue;
		const owner = findDoneMember(ctx.members, dep, ctx.all);
		if (!owner || (dep.status === "pending" && !planPendingDeps(dep, ctx))) return false;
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
	const match = [...tx.listBoardPosts(planId, { includeIsolated: false })]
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
		const [from, to] = [steps[i], steps[i + 1]];
		if (from && to) assertTicketTransition(from, to, ticketId);
	}
}

function completeAutoTaskTx(
	tx: PlanDbTx,
	args: Required<Pick<SettleEphemeralTicketInput, "planId" | "memberId" | "ticketId" | "now">> &
		Pick<SettleEphemeralTicketInput, "summary" | "handoffId" | "artifactDigests" | "sessionTaint">,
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
	const refId = args.handoffId?.trim() || working.ticketId;
	const fallbackDigest = {
		path: `handoffs/${refId}.json`.slice(0, 1024),
		sha256: sha256Hex(`${args.planId}:${working.ticketId}:${args.memberId}:${refId}:${summary}`),
	};
	const artifactDigests = working.artifactDigests.length
		? working.artifactDigests
		: [...(args.artifactDigests?.length ? args.artifactDigests : [fallbackDigest])];
	const taint = mergeTicketTaint(working, args.sessionTaint);
	if (working.budgetReserved && working.budgetReserved > 0) {
		settleBudgetTx(tx, args.planId, working.budgetReserved, 0, args.now);
	}
	const { budgetReserved: _b, ...cleanWorking } = working;
	putTicket(
		tx,
		cleanWorking,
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
	const all = target ? tx.listTickets(input.planId) : [];
	if (!target || !isAutoSettleableTask(target, input.memberId, all, input.presetBotId)) return EMPTY_SETTLE;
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
			const sessionTaint = extractSessionTaint(owner);
			const ok = completeAutoTaskTx(tx, {
				planId: input.planId,
				ticketId: depId,
				memberId: owner.memberId,
				summary,
				...(sessionTaint ? { sessionTaint } : {}),
				now: input.now,
			});
			if (ok) settledTicketIds.push(depId);
		}
	}
	const memberTaint = mergeSessionTaint(tx.getMember(input.planId, input.memberId), input.sessionTaint);
	if (completeAutoTaskTx(tx, { ...input, ticketId: target.ticketId, sessionTaint: memberTaint })) {
		settledTicketIds.push(target.ticketId);
	}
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
		t.kind !== "question" &&
		t.kind !== "blocker" &&
		(t.status === "ready" || t.status === "pending") &&
		!isTicketUnrevealedBlind(t) &&
		!bound.has(t.ticketId);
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
	if (tx.getPlan(planId)?.status !== "active") return NOT_APPLICABLE;
	const members = tx.listMembers(planId);
	if (!members.length || !members.every((m) => isTerminalMemberStatus(m.status))) return NOT_APPLICABLE;
	const initial = tx.listTickets(planId);
	const blocked = initial.some(
		(t) =>
			BLOCKING_STATUSES.has(t.status) &&
			(t.status === "parked" || t.status === "blocked" || !findDoneMember(members, t, initial)),
	);
	if (blocked) return NOT_APPLICABLE;
	const settled = new Set<string>();
	const advanced = new Set<string>();
	const doneMembers = members.filter(
		(m) => m.status === "done" && !m.autoSettleBlocked && Boolean(m.currentTicketId),
	);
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
			const sessionTaint = extractSessionTaint(m);
			const out = settleEphemeralTicketDoneTx(tx, {
				planId,
				memberId: m.memberId,
				...(m.presetBotId ? { presetBotId: m.presetBotId } : {}),
				ticketId,
				summary,
				...(sessionTaint ? { sessionTaint } : {}),
				now,
			});
			applySettleOutcome(out, settled, advanced);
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

export function applySettleOutcome(
	res: SettleTicketOutcome,
	settled: Set<string>,
	advanced: Set<string>,
): boolean {
	for (const id of res.settledTicketIds) settled.add(id);
	for (const id of res.advancedTicketIds) advanced.add(id);
	return res.planCompleted;
}

export function formatUnboundRemainingHint(unboundTicketIds: readonly string[]): string {
	return unboundTicketIds.length
		? ` All swarm members have finished, but unbound ready/pending ticket(s) remain (${unboundTicketIds.join(", ")}); settle or close them to complete the plan.`
		: "";
}
export function formatNeedsReviewHint(memberIds: readonly string[]): string {
	return memberIds.length
		? ` Members awaiting review: ${memberIds.map((id) => `@${id}`).join(", ")} (coordinator: call update_member(status="done") to settle).`
		: "";
}

export function buildPlanStatusOutcome(
	planId: string,
	snapshot: {
		plan: { status: string };
		tickets: readonly unknown[];
		doneTicketIds: readonly string[];
		readyTicketIds: readonly string[];
		blockedTicketIds: readonly string[];
	},
	unbound: readonly string[],
	members: readonly ResearchSwarmMemberSnapshot[],
): { text: string; details: Record<string, unknown> } {
	const needsReview = members.filter((m) => m.status === "needs_review").map((m) => m.memberId);
	const text = `Plan ${planId} [${snapshot.plan.status}]: done=${snapshot.doneTicketIds.length}/${snapshot.tickets.length}, ready=${snapshot.readyTicketIds.length}, blocked=${snapshot.blockedTicketIds.length}.${formatUnboundRemainingHint(unbound)}${formatNeedsReviewHint(needsReview)}`;
	return {
		text,
		details: {
			v: 1,
			action: "status",
			snapshot,
			...(unbound.length ? { unboundRemainingTicketIds: unbound } : {}),
			...(needsReview.length ? { needsReviewMemberIds: needsReview } : {}),
		},
	};
}
