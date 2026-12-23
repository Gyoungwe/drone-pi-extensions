import {
	applySettleOutcome,
	reconcilePlanTerminalStateTx,
	type SettleTicketOutcome,
	settleEphemeralTicketDoneTx,
} from "./member-ticket-settle.js";
import type { PlanDb } from "./plan-db.js";
import type { PlanDbTx } from "./plan-db-jsonl.js";
import { putTicket } from "./scheduler-ops.js";
import {
	findActiveBlindTicketsFor,
	isTerminalMemberStatus,
	isTicketUnrevealedBlind,
	normalizeKey,
	type ResearchSwarmMemberSnapshot,
} from "./swarm-board-schema.js";
import { assertTicketTransition, type ResearchTicket } from "./ticket-schema.js";
import { type ResearchPlanCallerAccess, toSessionTaint } from "./tool-auth.js";

export type EphemeralTerminalStatus = "failed" | "stopped";

function isHeldBy(ticket: ResearchTicket, memberId: string, scopeTicketId?: string): boolean {
	if (ticket.status !== "claimed" && ticket.status !== "running") return false;
	if (ticket.claimedBy) return ticket.claimedBy === memberId;
	return ticket.ticketId === scopeTicketId;
}

/** Fail-closed isolation check: true if the member has an active blind ticket or an unresolved/unrevealed scope ticket. */
export function isMemberScopeIsolatedTx(
	tx: PlanDbTx,
	planId: string,
	memberId: string,
	scopeTicketId?: string,
): boolean {
	if (findActiveBlindTicketsFor(tx.listTickets(planId), memberId).length > 0) return true;
	if (!scopeTicketId) return false;
	const linked = tx.getTicket(planId, scopeTicketId);
	return !linked || isTicketUnrevealedBlind(linked);
}

/**
 * Must run inside the same transaction as the member status write, so a crashed or aborted
 * ephemeral member never leaves its claimed/running steps stuck. Aborted members release the step
 * back to `ready` (via `parked`, as recoverTicketsTx does); failed members mark it `failed`.
 */
export function releaseEphemeralMemberTicketsTx(
	tx: PlanDbTx,
	input: {
		planId: string;
		memberId: string;
		scopeTicketId?: string;
		status: EphemeralTerminalStatus;
		failNote?: string;
		now: string;
	},
): string[] {
	const held = tx.listTickets(input.planId).filter((t) => isHeldBy(t, input.memberId, input.scopeTicketId));
	for (const ticket of held) {
		if (input.status === "failed") {
			assertTicketTransition(ticket.status, "failed", ticket.ticketId);
			const summary = input.failNote ? input.failNote.slice(0, 512) : ticket.summary;
			putTicket(tx, ticket, { status: "failed", ...(summary ? { summary } : {}) }, input.now);
			continue;
		}
		if (ticket.status === "running") assertTicketTransition("running", "parked", ticket.ticketId);
		assertTicketTransition(ticket.status === "running" ? "parked" : "claimed", "ready", ticket.ticketId);
		const { claimedBy: _c, attemptId: _a, ...released } = ticket;
		putTicket(tx, released, { status: "ready" }, input.now);
	}
	return held.map((t) => t.ticketId);
}

function canUpdateMemberSettleTicket(
	access: ResearchPlanCallerAccess,
	tx: PlanDbTx,
	planId: string,
	ticketId: string,
	previousTicketId?: string,
): boolean {
	if (access.isReadOnly) return false;
	const ticket = tx.getTicket(planId, ticketId);
	if (!ticket || (access.isTainted && !ticket.tainted)) return false;
	if (!access.isChild) return true;
	const key = normalizeKey(access.callerBotId);
	if (findActiveBlindTicketsFor(tx.listTickets(planId), access.callerBotId).length > 0) return false;
	if (
		(ticket.botId && normalizeKey(ticket.botId) !== key) ||
		(ticket.claimedBy && normalizeKey(ticket.claimedBy) !== key)
	)
		return false;
	if (normalizeKey(ticket.claimedBy) === key || normalizeKey(ticket.botId) === key) return true;
	if (previousTicketId !== ticketId) return false;
	return !tx
		.listMembers(planId)
		.some((m) => m.currentTicketId === ticketId && normalizeKey(m.memberId) !== key);
}

export function persistMemberUpdateWithSettle(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	updated: ResearchSwarmMemberSnapshot,
	summary: string | undefined,
	nowIso: string,
	previousTicketId?: string,
): SettleTicketOutcome & { readonly member: ResearchSwarmMemberSnapshot } {
	return db.transaction((tx) => {
		const tid = updated.currentTicketId;
		const sessionTaint = toSessionTaint(access);
		const isCoord = !access.isReadOnly && !access.isChild && !access.isTainted;
		const canSettle = Boolean(
			updated.status === "done" &&
				tid &&
				canUpdateMemberSettleTicket(access, tx, planId, tid, previousTicketId),
		);
		const { autoSettleBlocked: prevBlocked, ...baseMember } = updated;
		const autoSettleBlocked = isCoord
			? undefined
			: updated.status === "done" && tid && !canSettle
				? true
				: prevBlocked;
		const persisted: ResearchSwarmMemberSnapshot = {
			...baseMember,
			...(sessionTaint ? { tainted: true, taintSources: sessionTaint.taintSources } : {}),
			...(autoSettleBlocked ? { autoSettleBlocked: true } : {}),
		};
		tx.putMember(planId, persisted);
		const settled = new Set<string>();
		const advanced = new Set<string>();
		let planCompleted = false;
		if (canSettle && tid) {
			const res = settleEphemeralTicketDoneTx(tx, {
				planId,
				memberId: persisted.memberId,
				ticketId: tid,
				summary: summary ?? persisted.roleSummary,
				sessionTaint,
				now: nowIso,
			});
			planCompleted = applySettleOutcome(res, settled, advanced);
		} else if ((persisted.status === "failed" || persisted.status === "stopped") && !access.isReadOnly) {
			const isolated = isMemberScopeIsolatedTx(tx, planId, persisted.memberId, tid);
			releaseEphemeralMemberTicketsTx(tx, {
				planId,
				memberId: persisted.memberId,
				...(tid ? { scopeTicketId: tid } : {}),
				status: persisted.status,
				...(!isolated && summary ? { failNote: summary } : {}),
				now: nowIso,
			});
		}
		if (isTerminalMemberStatus(persisted.status) && isCoord) {
			planCompleted =
				applySettleOutcome(reconcilePlanTerminalStateTx(tx, planId, nowIso), settled, advanced) ||
				planCompleted;
		}
		return {
			member: persisted,
			settledTicketIds: [...settled],
			advancedTicketIds: [...advanced],
			planCompleted,
		};
	});
}
