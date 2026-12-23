import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { readHandoff } from "../store/handoffs.js";
import type { BuiltEphemeralBot } from "../tools/subagent-ephemeral.js";
import { settleBudgetTx } from "./claims.js";
import {
	applySettleOutcome,
	mergeSessionTaint,
	reconcilePlanTerminalStateTx,
	type SettleTicketOutcome,
	settleEphemeralTicketDoneTx,
} from "./member-ticket-settle.js";
import type { PlanDb } from "./plan-db.js";
import type { PlanDbTx } from "./plan-db-jsonl.js";
import { mergeTicketTaint, putTicket, type SessionTaintInput } from "./scheduler-ops.js";
import {
	createStaticBotConflictError,
	findActiveBlindTicketsFor,
	isTerminalMemberStatus,
	isTicketUnrevealedBlind,
	MAX_BOARD_POST_TEXT_CHARS,
	normalizeKey,
	type ResearchSwarmMemberSnapshot,
	type ResearchSwarmMemberStatus,
	sanitizeSwarmField,
} from "./swarm-board-schema.js";
import { type ArtifactDigest, assertTicketTransition, type ResearchTicket } from "./ticket-schema.js";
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
	presetBotId?: string,
): boolean {
	const all = tx.listTickets(planId);
	if (
		findActiveBlindTicketsFor(all, memberId).length > 0 ||
		(presetBotId && presetBotId !== memberId && findActiveBlindTicketsFor(all, presetBotId).length > 0)
	)
		return true;
	if (!scopeTicketId) return false;
	const linked = tx.getTicket(planId, scopeTicketId);
	return !linked || isTicketUnrevealedBlind(linked);
}

/** Runs inside the member status transaction so crashed/aborted members never leave tickets stuck. */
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
		if (ticket.budgetReserved && ticket.budgetReserved > 0) {
			settleBudgetTx(tx, input.planId, ticket.budgetReserved, 0, input.now);
		}
		const { budgetReserved: _b, ...ticketClean } = ticket;
		if (input.status === "failed") {
			assertTicketTransition(ticket.status, "failed", ticket.ticketId);
			const summary = input.failNote ? input.failNote.slice(0, 512) : ticket.summary;
			putTicket(tx, ticketClean, { status: "failed", ...(summary ? { summary } : {}) }, input.now);
			continue;
		}
		if (ticket.status === "running") assertTicketTransition("running", "parked", ticket.ticketId);
		assertTicketTransition(ticket.status === "running" ? "parked" : "claimed", "ready", ticket.ticketId);
		const { claimedBy: _c, attemptId: _a, ...released } = ticketClean;
		putTicket(tx, released, { status: "ready" }, input.now);
	}
	return held.map((t) => t.ticketId);
}

export function assertChildMemberUpdateAllowed(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	existing: ResearchSwarmMemberSnapshot,
	params: Record<string, unknown>,
	nextStatus: ResearchSwarmMemberStatus,
	nextTicketId: string | undefined,
): void {
	if (!access.isChild && !access.isTainted && !access.isReadOnly) {
		if (nextTicketId && !db.getTicket(planId, nextTicketId)) {
			throw new Error(`Ticket not found: ${nextTicketId}`);
		}
		return;
	}
	const who = access.isChild ? "child session" : "session";
	if (params.childSessionId !== undefined) {
		const raw = typeof params.childSessionId === "string" ? params.childSessionId.trim() : undefined;
		if (!raw || raw !== existing.childSessionId) {
			throw new Error(`Blocked: ${who} "${access.callerBotId}" cannot modify childSessionId.`);
		}
	}
	if (
		(isTerminalMemberStatus(existing.status) && nextStatus !== existing.status) ||
		(existing.autoSettleBlocked &&
			nextStatus !== existing.status &&
			nextStatus !== "failed" &&
			nextStatus !== "stopped")
	) {
		throw new Error(
			`Blocked: ${who} "${access.callerBotId}" cannot reset status "${existing.status}" to "${nextStatus}".`,
		);
	}
	const clearingTicket = typeof params.currentTicketId === "string" && params.currentTicketId.trim() === "";
	if (clearingTicket && existing.currentTicketId) {
		throw new Error(
			`Blocked: ${who} "${access.callerBotId}" cannot unbind currentTicketId "${existing.currentTicketId}".`,
		);
	}
	if (!nextTicketId) return;
	const nextTicket = db.getTicket(planId, nextTicketId);
	if (!nextTicket) throw new Error(`Ticket not found: ${nextTicketId}`);
	if (nextTicketId === existing.currentTicketId) return;
	const callerKey = normalizeKey(access.callerBotId);
	const isActiveBlind = findActiveBlindTicketsFor(db.listTickets(planId), access.callerBotId).length > 0;
	const explicitlyOwned =
		normalizeKey(nextTicket.claimedBy) === callerKey || normalizeKey(nextTicket.botId) === callerKey;
	const ownedByOther =
		(nextTicket.botId && normalizeKey(nextTicket.botId) !== callerKey) ||
		(nextTicket.claimedBy && normalizeKey(nextTicket.claimedBy) !== callerKey) ||
		db
			.listMembers(planId)
			.some((m) => m.currentTicketId === nextTicketId && normalizeKey(m.memberId) !== callerKey);
	const blindDenied =
		isTicketUnrevealedBlind(nextTicket) &&
		normalizeKey(nextTicket.claimedBy ?? nextTicket.botId) !== callerKey;
	if (existing.currentTicketId || isActiveBlind || !explicitlyOwned || ownedByOther || blindDenied) {
		throw new Error(
			`Blocked: child session "${access.callerBotId}" cannot rebind currentTicketId to "${nextTicketId}".`,
		);
	}
}

function canUpdateMemberSettleTicket(
	access: ResearchPlanCallerAccess,
	tx: PlanDbTx,
	opts: {
		planId: string;
		ticketId: string;
		previousTicketId?: string;
		mergedTaint?: SessionTaintInput;
		existing?: ResearchSwarmMemberSnapshot;
		updated?: ResearchSwarmMemberSnapshot;
	},
): boolean {
	if (access.isReadOnly) return false;
	const { planId, ticketId, previousTicketId, mergedTaint, existing, updated } = opts;
	const ticket = tx.getTicket(planId, ticketId);
	if (!ticket) return false;
	if (!access.isChild) return !(access.isTainted && !ticket.tainted && !ticket.allowTainted);
	if ((access.isTainted || mergedTaint?.tainted) && !ticket.tainted && !ticket.allowTainted) return false;
	const key = normalizeKey(access.callerBotId);
	const boundId =
		existing?.childSessionId && existing.childSessionId === access.runCtx?.sessionId
			? updated?.memberId
			: undefined;
	const boundKey = boundId ? normalizeKey(boundId) : undefined;
	const isOwner = (v: string | undefined) =>
		normalizeKey(v) === key || (!!boundKey && normalizeKey(v) === boundKey);
	const all = tx.listTickets(planId);
	if (
		findActiveBlindTicketsFor(all, access.callerBotId).length > 0 ||
		(boundId && findActiveBlindTicketsFor(all, boundId).length > 0)
	)
		return false;
	if ((ticket.botId && !isOwner(ticket.botId)) || (ticket.claimedBy && !isOwner(ticket.claimedBy)))
		return false;
	if (isOwner(ticket.claimedBy) || isOwner(ticket.botId)) return true;
	return (
		previousTicketId === ticketId &&
		!tx.listMembers(planId).some((m) => m.currentTicketId === ticketId && !isOwner(m.memberId))
	);
}

function buildPersistedMemberSnapshot(
	access: ResearchPlanCallerAccess,
	existing: ResearchSwarmMemberSnapshot | undefined,
	updated: ResearchSwarmMemberSnapshot,
	canSettle: boolean,
	mergedTaint: SessionTaintInput | undefined,
	isCoord: boolean,
): ResearchSwarmMemberSnapshot {
	const tid = updated.currentTicketId;
	const { autoSettleBlocked: prevBlocked, stoppedAt: prevStoppedAt, ...baseMember } = updated;
	const taintedBlocked = Boolean(
		!isCoord &&
			!access.isReadOnly &&
			updated.status === "done" &&
			tid &&
			!canSettle &&
			(access.isTainted || mergedTaint?.tainted),
	);
	const autoSettleBlocked = isCoord
		? undefined
		: updated.status === "done" && tid && !canSettle
			? true
			: (prevBlocked ?? existing?.autoSettleBlocked);
	const effectiveStatus: ResearchSwarmMemberStatus = taintedBlocked ? "needs_review" : updated.status;
	return {
		...baseMember,
		status: effectiveStatus,
		...(isTerminalMemberStatus(effectiveStatus) && prevStoppedAt ? { stoppedAt: prevStoppedAt } : {}),
		...(mergedTaint ? { tainted: true, taintSources: mergedTaint.taintSources } : {}),
		...(autoSettleBlocked ? { autoSettleBlocked: true } : {}),
	};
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
		const existing = tx.getMember(planId, updated.memberId);
		const tid = updated.currentTicketId;
		const mergedTaint = mergeSessionTaint(existing, updated, toSessionTaint(access));
		const isCoord = !access.isReadOnly && !access.isChild && !access.isTainted;
		const canSettle = Boolean(
			updated.status === "done" &&
				tid &&
				canUpdateMemberSettleTicket(access, tx, {
					planId,
					ticketId: tid,
					previousTicketId,
					mergedTaint,
					existing,
					updated,
				}),
		);
		const persisted = buildPersistedMemberSnapshot(
			access,
			existing,
			updated,
			canSettle,
			mergedTaint,
			isCoord,
		);
		tx.putMember(planId, persisted);
		const settled = new Set<string>();
		const advanced = new Set<string>();
		let planCompleted = false;
		if (canSettle && tid) {
			const res = settleEphemeralTicketDoneTx(tx, {
				planId,
				memberId: persisted.memberId,
				...(persisted.presetBotId ? { presetBotId: persisted.presetBotId } : {}),
				ticketId: tid,
				summary: summary ?? persisted.roleSummary,
				...(mergedTaint ? { sessionTaint: mergedTaint } : {}),
				now: nowIso,
			});
			planCompleted = applySettleOutcome(res, settled, advanced);
		} else if ((persisted.status === "failed" || persisted.status === "stopped") && !access.isReadOnly) {
			const isolated = isMemberScopeIsolatedTx(tx, planId, persisted.memberId, tid, persisted.presetBotId);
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

function matchesTicketOwner(ticket: ResearchTicket, memberId: string, presetBotId?: string): boolean {
	const ok = (val: string | undefined) =>
		!val ||
		normalizeKey(val) === normalizeKey(memberId) ||
		Boolean(presetBotId && normalizeKey(val) === normalizeKey(presetBotId));
	return ok(ticket.botId) && ok(ticket.claimedBy);
}

export function assertNoStaticBotConflictTx(
	tx: PlanDbTx,
	planId: string,
	memberId: string,
	built: BuiltEphemeralBot,
	existing: ResearchSwarmMemberSnapshot | undefined,
	scopeTicketId: string | undefined,
	dispatchToken: string | undefined,
): void {
	if (built.ephemeral !== false || !scopeTicketId) return;
	if (existing && !isTerminalMemberStatus(existing.status) && existing.currentTicketId) {
		if (existing.currentTicketId !== scopeTicketId) {
			throw createStaticBotConflictError(
				`Blocked: static bot "${memberId}" already has active ticket "${existing.currentTicketId}" in plan "${planId}" (status "${existing.status}"); dispatch sequentially or use a distinct ephemeralRole.id for ticket "${scopeTicketId}".`,
			);
		}
		if (existing.dispatchToken && dispatchToken && existing.dispatchToken !== dispatchToken) {
			throw createStaticBotConflictError(
				`Blocked: static bot "${memberId}" already has an active dispatch on ticket "${scopeTicketId}" in plan "${planId}".`,
			);
		}
	}
	const peer = tx
		.listMembers(planId)
		.find(
			(m) =>
				m.memberId !== memberId &&
				!isTerminalMemberStatus(m.status) &&
				m.currentTicketId === scopeTicketId &&
				m.dispatchToken &&
				dispatchToken &&
				m.dispatchToken !== dispatchToken,
		);
	if (peer) {
		throw createStaticBotConflictError(
			`Blocked: ticket "${scopeTicketId}" in plan "${planId}" is already actively dispatched by "${peer.memberId}".`,
		);
	}
}

export function advanceTicketToRunningTx(
	tx: PlanDbTx,
	planId: string,
	memberId: string,
	built: BuiltEphemeralBot,
	ticketId: string,
	priorTaint: SessionTaintInput | undefined,
	nowIso: string,
): void {
	const ticket = tx.getTicket(planId, ticketId);
	const hasBlocker = tx
		.listTickets(planId)
		.some((x) => x.kind === "blocker" && x.status === "blocked" && x.parentTicketId === ticketId);
	if (
		ticket?.kind !== "task" ||
		isTicketUnrevealedBlind(ticket) ||
		(ticket.status !== "ready" && ticket.status !== "claimed") ||
		!matchesTicketOwner(ticket, memberId, built.presetBotId) ||
		hasBlocker
	)
		return;
	if (ticket.status === "ready") assertTicketTransition("ready", "claimed", ticket.ticketId);
	assertTicketTransition("claimed", "running", ticket.ticketId);
	const taintPatch =
		priorTaint && (ticket.tainted || ticket.allowTainted) ? mergeTicketTaint(ticket, priorTaint) : {};
	putTicket(tx, ticket, { ...taintPatch, status: "running", claimedBy: memberId }, nowIso);
	tx.appendBoardPost(planId, {
		planId,
		authorId: memberId,
		authorName: built.bot.name,
		targetIds: ["coordinator"],
		kind: "progress",
		ticketId: ticket.ticketId,
		text: sanitizeSwarmField(`@${memberId} started ${ticket.ticketId}`, MAX_BOARD_POST_TEXT_CHARS, false),
		createdAt: nowIso,
	});
}

export function resolveHandoffArtifacts(
	handoffId: string | undefined,
	agentDir?: string,
): ArtifactDigest[] | undefined {
	if (!handoffId) return undefined;
	const handoff = readHandoff(handoffId, agentDir);
	if (!handoff?.artifacts?.length) return undefined;
	return handoff.artifacts
		.filter((a) => typeof a.path === "string" && a.path.trim().length > 0)
		.map((a) => ({
			path: a.path.trim().slice(0, 1024),
			sha256: sha256Hex(`${handoff.id}:${a.path}:${a.summary ?? ""}`),
		}));
}
