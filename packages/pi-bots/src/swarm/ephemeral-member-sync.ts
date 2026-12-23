import type {
	BuiltEphemeralBot,
	EphemeralMemberSync,
	EphemeralOutcomeLike,
} from "../tools/subagent-ephemeral.js";
import { resolveBuiltMemberId, resolveStaticAutoBind } from "./auto-bind.js";
import {
	advanceTicketToRunningTx,
	assertNoStaticBotConflictTx,
	releaseEphemeralMemberTicketsTx,
	resolveHandoffArtifacts,
} from "./ephemeral-recovery.js";
import { runMemberFinish, supersedeMemberFinish } from "./member-finish-retry.js";
import {
	mergeSessionTaint,
	reconcilePlanTerminalStateTx,
	settleEphemeralTicketDoneTx,
} from "./member-ticket-settle.js";
import { openPlanDb, type PlanDbBackendKind, type PlanDbTx } from "./plan-db.js";
import {
	findActiveBlindTicketsFor,
	isTerminalMemberStatus,
	isTicketUnrevealedBlind,
	MAX_BOARD_POST_TEXT_CHARS,
	type ResearchSwarmMemberSnapshot,
	type ResearchSwarmMemberStatus,
	sanitizeSwarmField,
} from "./swarm-board-schema.js";
import type { ArtifactDigest, ResearchTicket } from "./ticket-schema.js";

function statusFromEphemeralOutcome(outcome: EphemeralOutcomeLike): ResearchSwarmMemberStatus {
	if (outcome.status === "completed") return "done";
	if (outcome.status === "aborted") return "stopped";
	if (outcome.status === "failed") return "failed";
	return outcome.state === "needs_input" ? "waiting" : "working";
}
/** Fail closed: a member that is the assignee of an unrevealed blind ticket is always scoped (and isolated) to it. */
function resolveEphemeralScope(
	db: {
		getTicket(planId: string, id: string): ResearchTicket | undefined;
		listTickets(planId: string): ResearchTicket[];
	},
	planId: string,
	built: BuiltEphemeralBot,
	fallbackTicketId?: string,
): { ticketId?: string; isolated: boolean } {
	const memberId = resolveBuiltMemberId(built);
	const allTickets = db.listTickets(planId);
	const active = [
		...findActiveBlindTicketsFor(allTickets, memberId),
		...(built.presetBotId && built.presetBotId !== memberId
			? findActiveBlindTicketsFor(allTickets, built.presetBotId)
			: []),
	];
	const requestedTicketId = built.ticketId || fallbackTicketId;
	const ticketId = requestedTicketId || active[0]?.ticketId;
	const linked = requestedTicketId ? db.getTicket(planId, requestedTicketId) : undefined;
	const isolated =
		active.length > 0 || (Boolean(requestedTicketId) && (!linked || isTicketUnrevealedBlind(linked)));
	return { ...(ticketId ? { ticketId } : {}), isolated };
}
function syncEphemeralStart(
	built: BuiltEphemeralBot,
	agentDir?: string,
	dispatchToken?: string,
	backend?: PlanDbBackendKind,
): void {
	const planId = built.planId;
	if (!planId) return;
	const memberId = resolveBuiltMemberId(built);
	const db = openPlanDb({ agentDir, ...(backend ? { backend } : {}) });
	try {
		db.transaction((tx) => {
			if (!tx.getPlan(planId)) return;
			const nowIso = new Date().toISOString();
			const existing = tx.getMember(planId, memberId);
			const activeTicketId =
				existing && !isTerminalMemberStatus(existing.status) ? existing.currentTicketId : undefined;
			const scope = resolveEphemeralScope(tx, planId, built, activeTicketId);
			assertNoStaticBotConflictTx(tx, planId, memberId, built, existing, scope.ticketId, dispatchToken);
			const priorTaint = mergeSessionTaint(existing, built.sessionTaint);
			const linkedTicket = scope.ticketId ? tx.getTicket(planId, scope.ticketId) : undefined;
			const blockCleanAutoSettle = Boolean(
				existing?.autoSettleBlocked ||
					(built.parentTainted && linkedTicket && !linkedTicket.tainted && !linkedTicket.allowTainted),
			);
			tx.putMember(planId, {
				memberId,
				displayName: built.bot.name,
				roleSummary: built.roleSummary,
				brief: built.brief,
				ephemeral: built.ephemeral ?? true,
				...(built.presetBotId ? { presetBotId: built.presetBotId } : {}),
				status: "working",
				capabilities: built.capabilities,
				...(built.bot.model ? { model: built.bot.model } : {}),
				...(scope.ticketId ? { currentTicketId: scope.ticketId } : {}),
				...(dispatchToken ? { dispatchToken } : {}),
				...(priorTaint ? { tainted: true, taintSources: priorTaint.taintSources } : {}),
				...(blockCleanAutoSettle ? { autoSettleBlocked: true } : {}),
				spawnedAt: existing?.spawnedAt ?? nowIso,
				updatedAt: nowIso,
			});
			if (scope.ticketId && !scope.isolated) {
				advanceTicketToRunningTx(tx, planId, memberId, built, scope.ticketId, priorTaint, nowIso);
			}
		});
	} finally {
		db.close();
	}
}

function syncEphemeralSessionBound(
	built: BuiltEphemeralBot,
	sessionId: string,
	agentDir?: string,
	dispatchToken?: string,
	backend?: PlanDbBackendKind,
): void {
	const planId = built.planId;
	if (!planId || !sessionId) return;
	const memberId = resolveBuiltMemberId(built);
	const db = openPlanDb({ agentDir, ...(backend ? { backend } : {}) });
	try {
		db.transaction((tx) => {
			if (!tx.getPlan(planId)) return;
			const existing = tx.getMember(planId, memberId);
			if (existing?.status !== "working") return;
			if (dispatchToken && existing.dispatchToken !== dispatchToken) return;
			if (existing.dispatchToken && !dispatchToken) return;
			if (existing.childSessionId === sessionId) return;
			tx.putMember(planId, { ...existing, childSessionId: sessionId, updatedAt: new Date().toISOString() });
		});
	} finally {
		db.close();
	}
}

function shouldSkipEphemeralFinish(
	existing: ResearchSwarmMemberSnapshot | undefined,
	outcome: EphemeralOutcomeLike,
	dispatchToken?: string,
): boolean {
	if (!existing) return false;
	if (dispatchToken && existing.dispatchToken !== dispatchToken) return true;
	if (existing.dispatchToken && !dispatchToken) return true;
	if (isTerminalMemberStatus(existing.status)) return true;
	return Boolean(
		existing.childSessionId && outcome.sessionId && existing.childSessionId !== outcome.sessionId,
	);
}

function buildFinishedMemberSnapshot(opts: {
	built: BuiltEphemeralBot;
	existing: ResearchSwarmMemberSnapshot | undefined;
	nextStatus: ResearchSwarmMemberStatus;
	ticketId?: string;
	childSessionId?: string;
	dispatchToken?: string;
	sessionTaint?: ReturnType<typeof mergeSessionTaint>;
	keepNeedsReview: boolean;
	nowIso: string;
}): ResearchSwarmMemberSnapshot {
	const {
		built,
		existing,
		nextStatus,
		ticketId,
		childSessionId,
		dispatchToken,
		sessionTaint,
		keepNeedsReview,
		nowIso,
	} = opts;
	const presetBotId = built.presetBotId ?? existing?.presetBotId;
	const token = existing?.dispatchToken ?? dispatchToken;
	return {
		memberId: resolveBuiltMemberId(built),
		displayName: built.bot.name,
		roleSummary: existing?.roleSummary ?? built.roleSummary,
		brief: existing?.brief ?? built.brief,
		ephemeral: built.ephemeral ?? existing?.ephemeral ?? true,
		...(presetBotId ? { presetBotId } : {}),
		status: nextStatus,
		capabilities: existing?.capabilities ?? built.capabilities,
		...(built.bot.model ? { model: built.bot.model } : {}),
		...(ticketId ? { currentTicketId: ticketId } : {}),
		...(childSessionId ? { childSessionId } : {}),
		...(token ? { dispatchToken: token } : {}),
		...(sessionTaint ? { tainted: true, taintSources: sessionTaint.taintSources } : {}),
		...(keepNeedsReview ? { autoSettleBlocked: true } : {}),
		spawnedAt: existing?.spawnedAt ?? nowIso,
		updatedAt: nowIso,
		...(isTerminalMemberStatus(nextStatus) ? { stoppedAt: nowIso } : {}),
	};
}

function applyTicketOutcomeTx(
	tx: PlanDbTx,
	planId: string,
	memberId: string,
	built: BuiltEphemeralBot,
	nextStatus: ResearchSwarmMemberStatus,
	ticketId: string | undefined,
	isolated: boolean,
	outcome: EphemeralOutcomeLike,
	sessionTaint: ReturnType<typeof mergeSessionTaint>,
	artifactDigests: readonly ArtifactDigest[] | undefined,
	nowIso: string,
): void {
	if (nextStatus === "failed" || nextStatus === "stopped") {
		releaseEphemeralMemberTicketsTx(tx, {
			planId,
			memberId,
			...(ticketId ? { scopeTicketId: ticketId } : {}),
			status: nextStatus,
			...(!isolated && outcome.text ? { failNote: outcome.text } : {}),
			now: nowIso,
		});
	} else if (nextStatus === "done" && !isolated && ticketId) {
		settleEphemeralTicketDoneTx(tx, {
			planId,
			memberId,
			...(built.presetBotId ? { presetBotId: built.presetBotId } : {}),
			ticketId,
			summary: outcome.text,
			...(outcome.handoffId ? { handoffId: outcome.handoffId } : {}),
			...(artifactDigests?.length ? { artifactDigests } : {}),
			...(sessionTaint ? { sessionTaint } : {}),
			now: nowIso,
		});
	}
	if (isTerminalMemberStatus(nextStatus) && !isolated) reconcilePlanTerminalStateTx(tx, planId, nowIso);
}
function applyEphemeralFinishTx(
	tx: PlanDbTx,
	planId: string,
	built: BuiltEphemeralBot,
	outcome: EphemeralOutcomeLike,
	nowIso: string,
	dispatchToken?: string,
	artifactDigests?: readonly ArtifactDigest[],
): void {
	if (!tx.getPlan(planId)) return;
	const memberId = resolveBuiltMemberId(built);
	const existing = tx.getMember(planId, memberId);
	if (shouldSkipEphemeralFinish(existing, outcome, dispatchToken)) return;
	const rawNextStatus = statusFromEphemeralOutcome(outcome);
	const { ticketId, isolated } = resolveEphemeralScope(tx, planId, built, existing?.currentTicketId);
	const childSessionId = outcome.sessionId ?? existing?.childSessionId;
	const sessionTaint = mergeSessionTaint(existing, built.sessionTaint, outcome);
	const linkedTicket = ticketId ? tx.getTicket(planId, ticketId) : undefined;
	const keepNeedsReview = Boolean(
		(existing?.autoSettleBlocked || built.parentTainted) &&
			rawNextStatus === "done" &&
			linkedTicket &&
			!linkedTicket.tainted &&
			!linkedTicket.allowTainted,
	);
	const nextStatus: ResearchSwarmMemberStatus = keepNeedsReview ? "needs_review" : rawNextStatus;
	const terminal = isTerminalMemberStatus(nextStatus);
	const summaryText = isolated
		? `@${memberId} finished blind review step (${nextStatus}).`
		: `@${memberId} ${nextStatus}: ${outcome.text || (nextStatus === "waiting" ? "needs input" : "completed")}`;
	tx.putMember(
		planId,
		buildFinishedMemberSnapshot({
			built,
			existing,
			nextStatus,
			ticketId,
			childSessionId,
			dispatchToken,
			sessionTaint,
			keepNeedsReview,
			nowIso,
		}),
	);
	applyTicketOutcomeTx(
		tx,
		planId,
		memberId,
		built,
		nextStatus,
		ticketId,
		isolated,
		outcome,
		sessionTaint,
		artifactDigests,
		nowIso,
	);
	tx.appendBoardPost(planId, {
		planId,
		authorId: memberId,
		authorName: built.bot.name,
		targetIds: ["coordinator"],
		kind: terminal ? "handoff" : "progress",
		...(ticketId ? { ticketId } : {}),
		text: sanitizeSwarmField(summaryText, MAX_BOARD_POST_TEXT_CHARS, false),
		...(isolated ? { isolated: true } : {}),
		createdAt: nowIso,
	});
}
function syncEphemeralFinish(
	built: BuiltEphemeralBot,
	outcome: EphemeralOutcomeLike,
	agentDir?: string,
	dispatchToken?: string,
	backend?: PlanDbBackendKind,
): void {
	const planId = built.planId;
	if (!planId) return;
	const artifactDigests = resolveHandoffArtifacts(outcome.handoffId, agentDir);
	const db = openPlanDb({ agentDir, ...(backend ? { backend } : {}) });
	try {
		const nowIso = new Date().toISOString();
		db.transaction((tx) =>
			applyEphemeralFinishTx(tx, planId, built, outcome, nowIso, dispatchToken, artifactDigests),
		);
	} finally {
		db.close();
	}
}
export function createEphemeralMemberSync(
	agentDir?: string,
	backend?: PlanDbBackendKind,
): EphemeralMemberSync {
	return {
		resolveAutoBind: (query) =>
			resolveStaticAutoBind(query, () => openPlanDb({ agentDir, ...(backend ? { backend } : {}) })),
		onStart: (built, dispatchToken) => {
			syncEphemeralStart(built, agentDir, dispatchToken, backend);
			supersedeMemberFinish(`${built.planId}/${resolveBuiltMemberId(built)}`);
		},
		onSessionBound: (built, sessionId, dispatchToken) =>
			syncEphemeralSessionBound(built, sessionId, agentDir, dispatchToken, backend),
		onFinish: (built, outcome, dispatchToken) =>
			runMemberFinish(`${built.planId}/${resolveBuiltMemberId(built)}`, () =>
				syncEphemeralFinish(built, outcome, agentDir, dispatchToken, backend),
			),
	};
}
