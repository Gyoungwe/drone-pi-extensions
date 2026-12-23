import { persistMemberUpdateWithSettle } from "./ephemeral-recovery.js";
import type { PlanDb } from "./plan-db.js";
import {
	assertValidSwarmMemberId,
	isTerminalMemberStatus,
	isTicketUnrevealedBlind,
	isValidBoardPostKind,
	isValidMemberStatus,
	MAX_BOARD_POST_TEXT_CHARS,
	MAX_MEMBER_BRIEF_CHARS,
	MAX_MEMBER_DISPLAY_NAME_CHARS,
	MAX_MEMBER_ROLE_SUMMARY_CHARS,
	normalizeKey,
	parseBoardTargetIds,
	parseValidatedArtifacts,
	type ResearchSwarmBoardPostKind,
	type ResearchSwarmMemberCapabilities,
	type ResearchSwarmMemberSnapshot,
	type ResearchSwarmMemberStatus,
	redactBoardSnapshot,
	resolveBoardPostScope,
	SWARM_BOARD_ACTIONS,
	type SwarmBoardAction,
	sanitizeSwarmField,
} from "./swarm-board-schema.js";
import type { ArtifactDigest } from "./ticket-schema.js";
import type { ResearchPlanCallerAccess } from "./tool-auth.js";

export { SWARM_BOARD_ACTIONS, type SwarmBoardAction };

const optStr = (params: Record<string, unknown>, key: string): string | undefined =>
	typeof params[key] === "string" && params[key].trim() ? params[key].trim() : undefined;

const optNum = (params: Record<string, unknown>, key: string): number | undefined =>
	typeof params[key] === "number" && Number.isFinite(params[key]) ? params[key] : undefined;

const requireTicket = (db: PlanDb, planId: string, ticketId: string) => {
	const ticket = db.getTicket(planId, ticketId);
	if (!ticket) throw new Error(`Ticket not found: ${ticketId}`);
	return ticket;
};

function parseCapabilities(raw: unknown, access: ResearchPlanCallerAccess): ResearchSwarmMemberCapabilities {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { exec: false, egress: false };
	}
	const rec = raw as Record<string, unknown>;
	return {
		exec: Boolean(rec.exec === true && access.caps.exec),
		egress: Boolean(rec.egress === true && access.caps.egress),
	};
}

function buildSpawnedMember(
	access: ResearchPlanCallerAccess,
	params: Record<string, unknown>,
	existing: ResearchSwarmMemberSnapshot | undefined,
	nowIso: string,
): ResearchSwarmMemberSnapshot {
	const memberId = assertValidSwarmMemberId(optStr(params, "memberId") ?? "");
	const displayName = sanitizeSwarmField(
		optStr(params, "displayName") ?? memberId,
		MAX_MEMBER_DISPLAY_NAME_CHARS,
		true,
	);
	const roleSummary = sanitizeSwarmField(
		optStr(params, "roleSummary") ?? displayName,
		MAX_MEMBER_ROLE_SUMMARY_CHARS,
		true,
	);
	const rawBrief = optStr(params, "brief");
	if (!rawBrief) throw new Error('spawn_member requires non-empty "brief".');
	const brief = sanitizeSwarmField(rawBrief, MAX_MEMBER_BRIEF_CHARS, false);
	if (!brief) throw new Error('spawn_member requires non-empty sanitized "brief".');
	const rawStatus = params.status;
	if (rawStatus !== undefined && !isValidMemberStatus(rawStatus)) {
		throw new Error(`Invalid member status: ${String(rawStatus)}`);
	}
	const status: ResearchSwarmMemberStatus = rawStatus ?? "idle";
	const currentTicketId = optStr(params, "currentTicketId");
	const childSessionId = optStr(params, "childSessionId");
	const model = optStr(params, "model");
	const presetBotId = optStr(params, "presetBotId");
	return {
		memberId,
		displayName,
		roleSummary,
		brief,
		ephemeral: params.ephemeral !== false,
		...(presetBotId ? { presetBotId: sanitizeSwarmField(presetBotId, 64, true) } : {}),
		status,
		capabilities: parseCapabilities(params.capabilities, access),
		...(model ? { model: sanitizeSwarmField(model, 128, true) } : {}),
		...(currentTicketId ? { currentTicketId } : {}),
		...(childSessionId ? { childSessionId } : {}),
		spawnedAt: existing?.spawnedAt ?? nowIso,
		updatedAt: nowIso,
		...(isTerminalMemberStatus(status) ? { stoppedAt: nowIso } : {}),
	};
}

function runSpawnMember(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	params: Record<string, unknown>,
	nowIso: string,
): { text: string; details: Record<string, unknown> } {
	if (access.isChild || access.isTainted || access.isReadOnly) {
		throw new Error(`Blocked: caller "${access.callerBotId}" cannot execute "spawn_member".`);
	}
	if (!db.getPlan(planId)) throw new Error(`Plan not found: ${planId}`);
	const memberId = assertValidSwarmMemberId(optStr(params, "memberId") ?? "");
	const member = buildSpawnedMember(access, params, db.getMember(planId, memberId), nowIso);
	const linked = member.currentTicketId ? requireTicket(db, planId, member.currentTicketId) : undefined;
	const isolated = isTicketUnrevealedBlind(linked);
	const post = db.transaction((tx) => {
		tx.putMember(planId, member);
		return tx.appendBoardPost(planId, {
			planId,
			authorId: "coordinator",
			authorName: "Coordinator",
			targetIds: [member.memberId],
			kind: "brief",
			...(member.currentTicketId ? { ticketId: member.currentTicketId } : {}),
			text: sanitizeSwarmField(
				`Spawned @${member.memberId} (${member.displayName}) — ${member.roleSummary}`,
				MAX_BOARD_POST_TEXT_CHARS,
				false,
			),
			...(isolated ? { isolated: true } : {}),
			createdAt: nowIso,
		});
	});
	return {
		text: `Spawned swarm member @${member.memberId} (${member.displayName}) on plan ${planId} (board #${post.seq}).`,
		details: { v: 1, action: "spawn_member", member, post },
	};
}

function assertChildTicketRebindAllowed(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	existingTicketId: string | undefined,
	nextTicketId: string,
): void {
	const nextTicket = requireTicket(db, planId, nextTicketId);
	if (!access.isChild || nextTicketId === existingTicketId) return;
	const callerKey = normalizeKey(access.callerBotId);
	const ownedByOther =
		(nextTicket.botId && normalizeKey(nextTicket.botId) !== callerKey) ||
		(nextTicket.claimedBy && normalizeKey(nextTicket.claimedBy) !== callerKey) ||
		db
			.listMembers(planId)
			.some((m) => m.currentTicketId === nextTicketId && normalizeKey(m.memberId) !== callerKey);
	const blindDenied =
		isTicketUnrevealedBlind(nextTicket) &&
		normalizeKey(nextTicket.claimedBy ?? nextTicket.botId) !== callerKey;
	if (existingTicketId || ownedByOther || blindDenied) {
		throw new Error(
			`Blocked: child session "${access.callerBotId}" cannot rebind currentTicketId to "${nextTicketId}".`,
		);
	}
}

function runUpdateMember(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	params: Record<string, unknown>,
	nowIso: string,
): { text: string; details: Record<string, unknown> } {
	if (!db.getPlan(planId)) throw new Error(`Plan not found: ${planId}`);
	const requestedId = optStr(params, "memberId");
	if (access.isChild && requestedId && requestedId !== access.callerBotId) {
		throw new Error(`Blocked: child session "${access.callerBotId}" cannot update member "${requestedId}".`);
	}
	const memberId = access.isChild ? access.callerBotId : requestedId;
	if (!memberId) throw new Error('update_member requires non-empty "memberId".');
	const existing = db.getMember(planId, memberId);
	if (!existing) throw new Error(`Swarm member not found: ${planId}/${memberId}`);
	let nextStatus = existing.status;
	if (params.status !== undefined) {
		if (!isValidMemberStatus(params.status)) {
			throw new Error(`Invalid member status: ${String(params.status)}`);
		}
		nextStatus = params.status;
	}
	const nextTicketId =
		params.currentTicketId === ""
			? undefined
			: (optStr(params, "currentTicketId") ?? existing.currentTicketId);
	const nextChildSessionId =
		params.childSessionId === "" ? undefined : (optStr(params, "childSessionId") ?? existing.childSessionId);
	const nextRoleSummary = optStr(params, "roleSummary")
		? sanitizeSwarmField(optStr(params, "roleSummary") ?? "", MAX_MEMBER_ROLE_SUMMARY_CHARS, true)
		: existing.roleSummary;
	const nextModel = optStr(params, "model")
		? sanitizeSwarmField(optStr(params, "model") ?? "", 128, true)
		: existing.model;
	if (nextTicketId)
		assertChildTicketRebindAllowed(access, db, planId, existing.currentTicketId, nextTicketId);
	const updated: ResearchSwarmMemberSnapshot = {
		...existing,
		status: nextStatus,
		roleSummary: nextRoleSummary,
		...(nextModel ? { model: nextModel } : {}),
		...(nextTicketId ? { currentTicketId: nextTicketId } : { currentTicketId: undefined }),
		...(nextChildSessionId ? { childSessionId: nextChildSessionId } : { childSessionId: undefined }),
		updatedAt: nowIso,
		...(isTerminalMemberStatus(nextStatus) ? { stoppedAt: existing.stoppedAt ?? nowIso } : {}),
	};
	const settle = persistMemberUpdateWithSettle(
		access,
		db,
		planId,
		updated,
		optStr(params, "summary"),
		nowIso,
		existing.currentTicketId,
	);
	const settleNote = settle.settledTicketIds.length
		? ` Settled: ${settle.settledTicketIds.join(", ")}${settle.planCompleted ? " (plan completed)." : "."}`
		: settle.planCompleted
			? " Plan completed."
			: "";
	return {
		text: `Updated swarm member @${memberId} status=${settle.member.status}.${settleNote}`,
		details: {
			v: 1,
			action: "update_member",
			member: settle.member,
			...(settle.settledTicketIds.length ? { settledTicketIds: settle.settledTicketIds } : {}),
			...(settle.advancedTicketIds.length ? { advancedTicketIds: settle.advancedTicketIds } : {}),
			...(settle.planCompleted ? { planCompleted: true } : {}),
		},
	};
}

function runPostBoard(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	params: Record<string, unknown>,
	nowIso: string,
): { text: string; details: Record<string, unknown> } {
	if (!db.getPlan(planId)) throw new Error(`Plan not found: ${planId}`);
	const requestedAuthor = optStr(params, "authorId");
	if (access.isChild && requestedAuthor && requestedAuthor !== access.callerBotId) {
		throw new Error(
			`Blocked: child session "${access.callerBotId}" cannot spoof board authorId "${requestedAuthor}".`,
		);
	}
	const authorId = access.isChild ? access.callerBotId : (requestedAuthor ?? "coordinator");
	const rawKind = params.kind;
	if (rawKind !== undefined && !isValidBoardPostKind(rawKind)) {
		throw new Error(`Invalid board post kind: ${String(rawKind)}`);
	}
	const kind: ResearchSwarmBoardPostKind = isValidBoardPostKind(rawKind) ? rawKind : "progress";
	const rawText = optStr(params, "text");
	if (!rawText) throw new Error('post_board requires non-empty "text".');
	const text = sanitizeSwarmField(rawText, MAX_BOARD_POST_TEXT_CHARS, false);
	if (!text) throw new Error('post_board requires non-empty sanitized "text".');
	const { ticketId, isolated } = resolveBoardPostScope(
		db.listTickets(planId),
		optStr(params, "ticketId"),
		access.isChild ? access.callerBotId : undefined,
		params.isolated === true,
	);
	const artifacts = parseValidatedArtifacts(params.artifacts);
	const authorName = optStr(params, "authorName")
		? sanitizeSwarmField(optStr(params, "authorName") ?? "", MAX_MEMBER_DISPLAY_NAME_CHARS, true)
		: undefined;
	const post = db.appendBoardPost(planId, {
		planId,
		authorId,
		...(authorName ? { authorName } : {}),
		targetIds: parseBoardTargetIds(params.targetIds),
		kind,
		...(ticketId ? { ticketId } : {}),
		text,
		...(artifacts ? { artifacts } : {}),
		...(isolated ? { isolated: true } : {}),
		createdAt: nowIso,
	});
	return {
		text: `Posted #${post.seq} (${post.kind}) to swarm board of ${planId}${post.isolated ? " [isolated]" : ""}.`,
		details: { v: 1, action: "post_board", post },
	};
}

function runReadBoard(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	planId: string,
	params: Record<string, unknown>,
): { text: string; details: Record<string, unknown> } {
	if (!db.getPlan(planId)) throw new Error(`Plan not found: ${planId}`);
	const sinceSeq = optNum(params, "sinceSeq");
	const limit = optNum(params, "limit");
	const filterAuthorId = optStr(params, "authorId");
	const rawKind = params.kind;
	if (rawKind !== undefined && !isValidBoardPostKind(rawKind)) {
		throw new Error(`Invalid board post kind filter: ${String(rawKind)}`);
	}
	const authorizedViewerId = access.isChild ? access.callerBotId : undefined;
	const redacted = redactBoardSnapshot(
		db.listMembers(planId),
		db.listBoardPosts(planId, { sinceSeq, includeIsolated: true }),
		db.listTickets(planId),
		authorizedViewerId,
	);
	let posts = redacted.posts;
	if (filterAuthorId) posts = posts.filter((p) => p.authorId === filterAuthorId);
	if (rawKind) posts = posts.filter((p) => p.kind === rawKind);
	if (limit !== undefined) posts = posts.slice(0, Math.max(0, Math.floor(limit)));
	return {
		text: `Swarm board ${planId}: members=${redacted.members.length}, posts=${posts.length}, redacted=${redacted.redactedBoardPostCount}.`,
		details: {
			v: 1,
			action: "read_board",
			members: redacted.members,
			posts,
			redactedBoardPostCount: redacted.redactedBoardPostCount,
		},
	};
}

export function runSwarmBoardAction(
	access: ResearchPlanCallerAccess,
	db: PlanDb,
	action: SwarmBoardAction,
	planId: string,
	params: Record<string, unknown>,
	nowMs: number,
): { text: string; details: Record<string, unknown> } {
	const nowIso = new Date(nowMs).toISOString();
	if (action === "spawn_member") return runSpawnMember(access, db, planId, params, nowIso);
	if (action === "update_member") return runUpdateMember(access, db, planId, params, nowIso);
	if (action === "post_board") return runPostBoard(access, db, planId, params, nowIso);
	return runReadBoard(access, db, planId, params);
}

export function postMilestoneForOutcome(options: {
	db: PlanDb;
	planId: string;
	action: string;
	access: ResearchPlanCallerAccess;
	text: string;
	details: Record<string, unknown>;
	nowMs: number;
}): void {
	const { db, planId, action, access, text, details, nowMs } = options;
	const kindMap: Record<string, ResearchSwarmBoardPostKind> = {
		create: "system",
		submit_param_card: "decision",
		confirm_freeze: "decision",
		submit_artifact: "handoff",
		submit_review: "review",
		resolve_blocker: "decision",
		shift_handover: "system",
	};
	const kind = kindMap[action];
	if (!kind) return;
	const ticket = (details.reviewTicket ?? details.ticket) as
		| { ticketId?: string; claimedBy?: string; artifactDigests?: readonly ArtifactDigest[]; status?: string }
		| undefined;
	const ticketId = ticket?.ticketId;
	const linked = ticketId ? db.getTicket(planId, ticketId) : undefined;
	const isolated =
		(action === "submit_review" && ticket?.status !== "done") || isTicketUnrevealedBlind(linked);
	const authorId =
		action === "submit_review" || action === "submit_artifact" || action === "submit_param_card"
			? access.isChild
				? access.callerBotId
				: (ticket?.claimedBy ?? "coordinator")
			: "coordinator";
	const artifacts =
		action === "submit_artifact" &&
		Array.isArray(ticket?.artifactDigests) &&
		ticket.artifactDigests.length > 0
			? [...ticket.artifactDigests]
			: undefined;
	db.appendBoardPost(planId, {
		planId,
		authorId,
		targetIds: [],
		kind,
		...(ticketId ? { ticketId } : {}),
		text: sanitizeSwarmField(text, MAX_BOARD_POST_TEXT_CHARS, false),
		...(artifacts ? { artifacts } : {}),
		...(isolated ? { isolated: true } : {}),
		createdAt: new Date(nowMs).toISOString(),
	});
}
