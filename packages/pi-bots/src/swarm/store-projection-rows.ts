import { stripControlAndInvisible } from "@gyoungwe/node-runtime/text-safety";
import type { PlanDbBackendKind } from "./plan-db.js";
import {
	buildRawTicketForRedact,
	collectPlanIsolation,
	isViewerAuthorizedForTicket,
	mapPlanStatus,
	type ProjectedPlanBoard,
	type ProjectedTicketSnapshot,
	parseArtifactDigests,
	parseNonEmptyStrings,
	readPlanMeta,
} from "./store-projection-types.js";
import {
	asNum,
	asRec,
	asStr,
	collectStringCandidates,
	isIsolatedVisibility,
	isMarkedIsolated,
	normKey,
	parsePayloadJson,
	type Rec,
} from "./store-readonly-io.js";
import {
	isTicketUnrevealedBlind,
	type ResearchSwarmBoardPostKind,
	type ResearchSwarmBoardPostRecord,
	type ResearchSwarmMemberSnapshot,
	type ResearchSwarmMemberStatus,
	redactBoardSnapshot,
	SWARM_BOARD_POST_KINDS,
	SWARM_MEMBER_STATUSES,
} from "./swarm-board-schema.js";
import type {
	BlindVisibility,
	FrozenParameterCarrier,
	ParameterCard,
	ResearchTicket,
	TicketKind,
	TicketStatus,
} from "./ticket-schema.js";

const VALID_KINDS = new Set<TicketKind>(["task", "blind_review", "question", "param_card", "blocker"]);
const VALID_STATUSES = new Set<TicketStatus>([
	"pending",
	"ready",
	"claimed",
	"running",
	"parked",
	"done",
	"blocked",
	"invalidated",
	"failed",
]);
const VALID_MEMBER_STATUSES = new Set<ResearchSwarmMemberStatus>(SWARM_MEMBER_STATUSES);
const VALID_POST_KINDS = new Set<ResearchSwarmBoardPostKind>(SWARM_BOARD_POST_KINDS);
const DEFAULT_MAX_BOARD_POSTS = 500;

export function mergeTicketRow(row: Rec): Rec {
	const payload = parsePayloadJson(row.payload_json);
	const status = asStr(row.status) ?? asStr(payload?.status);
	const colBlind = asStr(row.blind_visibility);
	const payBlind = asStr(payload?.blindVisibility) ?? asStr(payload?.blind_visibility);
	const kind = asStr(row.kind) ?? asStr(payload?.kind);
	const forceIsolated =
		status !== "done" &&
		(normKey(kind ?? "") === "blind_review" ||
			isIsolatedVisibility(colBlind) ||
			isIsolatedVisibility(payBlind));
	return {
		...(payload ?? {}),
		...row,
		ticketId: asStr(row.ticket_id) ?? asStr(payload?.ticketId) ?? asStr(payload?.id) ?? asStr(row.ticketId),
		planId: asStr(row.plan_id) ?? asStr(payload?.planId) ?? asStr(row.planId),
		kind,
		status,
		blindVisibility: forceIsolated ? "isolated" : (colBlind ?? payBlind ?? asStr(row.blindVisibility)),
		tainted:
			row.tainted !== undefined && row.tainted !== null ? Boolean(row.tainted) : Boolean(payload?.tainted),
		reworkRound: row.rework_round ?? payload?.reworkRound ?? row.reworkRound,
		maxReworkRounds: row.max_rework_rounds ?? payload?.maxReworkRounds ?? row.maxReworkRounds,
		createdAt: asStr(row.created_at) ?? asStr(payload?.createdAt) ?? asStr(row.createdAt),
		updatedAt: asStr(row.updated_at) ?? asStr(payload?.updatedAt) ?? asStr(row.updatedAt),
	};
}

export function mergeMemberRow(row: Rec): Rec {
	const payload = parsePayloadJson(row.payload_json);
	return {
		...(payload ?? {}),
		...row,
		memberId: asStr(row.member_id) ?? asStr(payload?.memberId) ?? asStr(row.memberId),
		displayName: asStr(row.display_name) ?? asStr(payload?.displayName) ?? asStr(row.displayName),
		roleSummary: asStr(row.role_summary) ?? asStr(payload?.roleSummary) ?? asStr(row.roleSummary),
		brief: asStr(row.brief) ?? asStr(payload?.brief) ?? asStr(row.brief),
		ephemeral:
			row.ephemeral !== undefined && row.ephemeral !== null
				? Boolean(row.ephemeral)
				: Boolean(payload?.ephemeral),
		presetBotId: asStr(row.preset_bot_id) ?? asStr(payload?.presetBotId) ?? asStr(row.presetBotId),
		status: asStr(row.status) ?? asStr(payload?.status) ?? asStr(row.status),
		model: asStr(row.model) ?? asStr(payload?.model) ?? asStr(row.model),
		currentTicketId:
			asStr(row.current_ticket_id) ?? asStr(payload?.currentTicketId) ?? asStr(row.currentTicketId),
		childSessionId:
			asStr(row.child_session_id) ?? asStr(payload?.childSessionId) ?? asStr(row.childSessionId),
		spawnedAt: asStr(row.spawned_at) ?? asStr(payload?.spawnedAt) ?? asStr(row.spawnedAt),
		updatedAt: asStr(row.updated_at) ?? asStr(payload?.updatedAt) ?? asStr(row.updatedAt),
		stoppedAt: asStr(row.stopped_at) ?? asStr(payload?.stoppedAt) ?? asStr(row.stoppedAt),
		isolated: isMarkedIsolated(row) || isMarkedIsolated(payload),
	};
}

interface MergedPostRow {
	readonly post: ResearchSwarmBoardPostRecord;
	readonly forceRedact: boolean;
}

function hasBlankExplicitTicket(obj: Rec | null, key: string): boolean {
	if (!obj || !Object.hasOwn(obj, key)) return false;
	const value = obj[key];
	return value === null || (typeof value === "string" && !stripControlAndInvisible(value).trim());
}

function mergePostRow(row: Rec, planId: string, storageBackend: PlanDbBackendKind): MergedPostRow | null {
	const payload = parsePayloadJson(row.payload_json);
	const authorId = asStr(row.author_id) ?? asStr(payload?.authorId) ?? asStr(row.authorId);
	if (!authorId) return null;
	const rawKind = asStr(row.kind) ?? asStr(payload?.kind) ?? asStr(row.kind);
	const kind: ResearchSwarmBoardPostKind = VALID_POST_KINDS.has(rawKind as ResearchSwarmBoardPostKind)
		? (rawKind as ResearchSwarmBoardPostKind)
		: "progress";
	const isolated = isMarkedIsolated(row) || isMarkedIsolated(payload);
	const candidates = collectStringCandidates(
		row.ticket_id,
		row.ticketId,
		payload?.ticketId,
		payload?.ticket_id,
	);
	const colTicketEmpty =
		(storageBackend === "sqlite" || Object.hasOwn(row, "ticket_id")) &&
		hasBlankExplicitTicket(row, "ticket_id");
	const payloadTicketEmpty =
		hasBlankExplicitTicket(payload, "ticketId") || hasBlankExplicitTicket(payload, "ticket_id");
	const forceRedact =
		new Set(candidates).size > 1 ||
		(colTicketEmpty && (isolated || candidates.length > 0)) ||
		(payloadTicketEmpty && candidates.length > 0);
	const ticketId = candidates[0];
	const targetIds = parseNonEmptyStrings(payload?.targetIds ?? row.targetIds ?? row.target_ids);
	const artifacts = parseArtifactDigests(payload?.artifacts ?? row.artifacts);
	const authorName = asStr(row.author_name ?? payload?.authorName ?? row.authorName);
	const text =
		typeof row.text === "string" ? row.text : typeof payload?.text === "string" ? payload.text : "";
	return {
		forceRedact,
		post: {
			seq: Math.max(0, Math.floor(asNum(row.seq ?? payload?.seq, 0))),
			planId,
			authorId,
			...(authorName ? { authorName } : {}),
			targetIds,
			kind,
			...(ticketId ? { ticketId } : {}),
			text: stripControlAndInvisible(text).trim(),
			...(artifacts.length > 0 ? { artifacts } : {}),
			...(isolated ? { isolated: true } : {}),
			createdAt: asStr(row.created_at ?? payload?.createdAt ?? row.createdAt) ?? new Date(0).toISOString(),
		},
	};
}

function toMemberSnapshot(raw: Rec): ResearchSwarmMemberSnapshot | null {
	const memberId = asStr(raw.memberId);
	if (!memberId) return null;
	const status: ResearchSwarmMemberStatus = VALID_MEMBER_STATUSES.has(raw.status as ResearchSwarmMemberStatus)
		? (raw.status as ResearchSwarmMemberStatus)
		: "idle";
	const capRec = asRec(raw.capabilities);
	const spawnedAt = asStr(raw.spawnedAt ?? raw.createdAt) ?? new Date(0).toISOString();
	const updatedAt = asStr(raw.updatedAt) ?? spawnedAt;
	const presetBotId = asStr(raw.presetBotId);
	const model = asStr(raw.model);
	const currentTicketId = asStr(raw.currentTicketId);
	const childSessionId = asStr(raw.childSessionId);
	const stoppedAt = asStr(raw.stoppedAt);
	return {
		memberId,
		displayName: asStr(raw.displayName) ?? memberId,
		roleSummary: typeof raw.roleSummary === "string" ? stripControlAndInvisible(raw.roleSummary).trim() : "",
		brief: typeof raw.brief === "string" ? stripControlAndInvisible(raw.brief).trim() : "",
		ephemeral: Boolean(raw.ephemeral),
		...(presetBotId ? { presetBotId } : {}),
		status,
		capabilities: { exec: Boolean(capRec?.exec), egress: Boolean(capRec?.egress) },
		...(model ? { model } : {}),
		...(currentTicketId ? { currentTicketId } : {}),
		...(childSessionId ? { childSessionId } : {}),
		spawnedAt,
		updatedAt,
		...(stoppedAt ? { stoppedAt } : {}),
	};
}

function toTicketSnapshot(
	raw: Rec,
	planId: string,
	authorizedViewerId?: string,
): { readonly projected: ProjectedTicketSnapshot; readonly rawForRedact: ResearchTicket } | null {
	const ticketId = asStr(raw.ticketId ?? raw.id ?? raw.ticket_id);
	if (!ticketId) return null;
	const kind: TicketKind = VALID_KINDS.has(raw.kind as TicketKind) ? (raw.kind as TicketKind) : "task";
	const status: TicketStatus = VALID_STATUSES.has(raw.status as TicketStatus)
		? (raw.status as TicketStatus)
		: "pending";
	const blindVisibility: BlindVisibility =
		isIsolatedVisibility(raw.blindVisibility) || isIsolatedVisibility(raw.blind_visibility)
			? "isolated"
			: "revealed";
	const assigneeBotId = asStr(raw.botId ?? raw.assigneeBotId ?? raw.assignee_bot_id);
	const claimedBy = asStr(raw.claimedBy ?? raw.claimed_by);
	const unrevealed =
		isTicketUnrevealedBlind({ kind, blindVisibility, status }) &&
		!isViewerAuthorizedForTicket(authorizedViewerId, claimedBy, assigneeBotId);
	const createdAt = asStr(raw.createdAt ?? raw.created_at) ?? new Date(0).toISOString();
	const updatedAt = asStr(raw.updatedAt ?? raw.updated_at) ?? createdAt;
	const childSessionId = unrevealed ? undefined : asStr(raw.childSessionId ?? raw.child_session_id);
	const operationId = asStr(raw.operationId ?? raw.operation_id);
	const summary = unrevealed ? undefined : asStr(raw.summary);
	const retryReason = unrevealed ? undefined : asStr(raw.retryReason);
	const blockerReason = unrevealed ? undefined : asStr(raw.blockerReason);
	const pendingParamCard = unrevealed ? undefined : (asRec(raw.pendingParamCard) as ParameterCard | null);
	const frozenPlanRef = unrevealed ? undefined : (asRec(raw.frozenPlanRef) as FrozenParameterCarrier | null);
	const projected: ProjectedTicketSnapshot = {
		ticketId,
		planId,
		title: asStr(raw.title) ?? ticketId,
		kind,
		status,
		...(assigneeBotId ? { assigneeBotId } : {}),
		...(claimedBy ? { claimedBy } : {}),
		...(childSessionId ? { childSessionId } : {}),
		deps: parseNonEmptyStrings(raw.deps),
		artifactDigests: unrevealed ? [] : parseArtifactDigests(raw.artifactDigests),
		reworkRound: Math.max(0, Math.floor(asNum(raw.reworkRound, 0))),
		maxReworkRounds: Math.max(0, Math.floor(asNum(raw.maxReworkRounds, 2))),
		blindVisibility,
		tainted: Boolean(raw.tainted),
		taintSources: unrevealed ? [] : parseNonEmptyStrings(raw.taintSources),
		...(operationId ? { operationId } : {}),
		...(summary ? { summary } : {}),
		...(retryReason ? { retryReason } : {}),
		...(blockerReason ? { blockerReason } : {}),
		...(pendingParamCard ? { pendingParamCard } : {}),
		...(frozenPlanRef ? { frozenPlanRef } : {}),
		createdAt,
		updatedAt,
	};
	return { projected, rawForRedact: buildRawTicketForRedact(projected) };
}

function redactIsolatedMemberSessions(
	members: readonly ResearchSwarmMemberSnapshot[],
	rawTickets: readonly Rec[],
	rawMembers: readonly Rec[],
	ticketPairs: ReadonlyArray<{
		readonly projected: ProjectedTicketSnapshot;
		readonly rawForRedact: ResearchTicket;
	}>,
	authorizedViewerId?: string,
): ResearchSwarmMemberSnapshot[] {
	const iso = collectPlanIsolation(rawTickets, rawMembers);
	const viewerKey = authorizedViewerId ? normKey(authorizedViewerId) : "";
	const authorizedTicketViewers = new Set(
		ticketPairs
			.filter((p) => isTicketUnrevealedBlind(p.rawForRedact))
			.map((p) => normKey(p.projected.claimedBy ?? p.projected.assigneeBotId ?? ""))
			.filter(Boolean),
	);
	const isolatedMemberIds = new Set(
		rawMembers.filter((m) => isMarkedIsolated(m)).map((m) => normKey(asStr(m.memberId) ?? "")),
	);
	return members.map((member) => {
		if (!member.childSessionId || !iso.sessionIds.has(member.childSessionId)) return member;
		const memberKey = normKey(member.memberId);
		const presetKey = normKey(member.presetBotId ?? "");
		const selfMatch = Boolean(viewerKey && memberKey === viewerKey);
		const presetMatch = Boolean(
			viewerKey &&
				presetKey === viewerKey &&
				!isolatedMemberIds.has(memberKey) &&
				authorizedTicketViewers.has(viewerKey),
		);
		if (selfMatch || presetMatch) return member;
		const { childSessionId: _hidden, ...rest } = member;
		return rest;
	});
}

function filterBoardPosts(
	rawPosts: readonly Rec[],
	planId: string,
	storageBackend: PlanDbBackendKind,
	isolatedAssigneeKeys: ReadonlySet<string>,
	authorizedViewerId?: string,
): { readonly posts: ResearchSwarmBoardPostRecord[]; readonly forceRedactedCount: number } {
	const viewerKey = authorizedViewerId ? normKey(authorizedViewerId) : "";
	let forceRedactedCount = 0;
	const posts: ResearchSwarmBoardPostRecord[] = [];
	for (const r of rawPosts) {
		const merged = mergePostRow(r, planId, storageBackend);
		if (!merged) continue;
		const authorKey = normKey(merged.post.authorId);
		if (
			merged.forceRedact ||
			(!merged.post.ticketId && isolatedAssigneeKeys.has(authorKey) && authorKey !== viewerKey)
		) {
			forceRedactedCount += 1;
			continue;
		}
		posts.push(merged.post);
	}
	return { posts, forceRedactedCount };
}

export function assembleProjectedBoard(
	planRow: Rec,
	rawTickets: readonly Rec[],
	rawMembers: readonly Rec[],
	rawPosts: readonly Rec[],
	storageBackend: PlanDbBackendKind,
	options?: { readonly authorizedViewerId?: string; readonly maxBoardPosts?: number },
): ProjectedPlanBoard | null {
	const planId = asStr(planRow.planId ?? planRow.plan_id);
	if (!planId) return null;
	const ticketPairs = rawTickets.flatMap((r) => {
		const pair = toTicketSnapshot(r, planId, options?.authorizedViewerId);
		return pair ? [pair] : [];
	});
	const members = rawMembers
		.flatMap((r) => {
			const m = toMemberSnapshot(r);
			return m ? [m] : [];
		})
		.sort((a, b) => a.spawnedAt.localeCompare(b.spawnedAt) || a.memberId.localeCompare(b.memberId));
	const iso = collectPlanIsolation(rawTickets, rawMembers);
	const { posts, forceRedactedCount } = filterBoardPosts(
		rawPosts,
		planId,
		storageBackend,
		iso.assigneeKeys,
		options?.authorizedViewerId,
	);
	const redacted = redactBoardSnapshot(
		members,
		posts,
		ticketPairs.map((p) => p.rawForRedact),
		options?.authorizedViewerId,
	);
	const finalMembers = redactIsolatedMemberSessions(
		redacted.members,
		rawTickets,
		rawMembers,
		ticketPairs,
		options?.authorizedViewerId,
	);
	const maxPosts = Math.max(0, Math.floor(options?.maxBoardPosts ?? DEFAULT_MAX_BOARD_POSTS));
	const boundedPosts =
		maxPosts === 0 ? [] : redacted.posts.length > maxPosts ? redacted.posts.slice(-maxPosts) : redacted.posts;
	const swarmId = asStr(planRow.swarmId ?? planRow.swarm_id);
	const projectDir = asStr(planRow.projectDir ?? planRow.project_dir);
	const { projectName, sessionId } = readPlanMeta(planRow, projectDir);
	return {
		planId,
		...(swarmId ? { swarmId } : {}),
		title: asStr(planRow.title) ?? planId,
		...(projectDir ? { projectDir } : {}),
		...(projectName ? { projectName } : {}),
		...(sessionId ? { sessionId } : {}),
		status: mapPlanStatus(planRow.status),
		storageBackend,
		rootBudgetUsed: Math.max(0, asNum(planRow.rootBudgetUsed ?? planRow.root_budget_used, 0)),
		rootBudgetLimit: Math.max(0, asNum(planRow.rootBudgetLimit ?? planRow.root_budget_limit, 0)),
		tickets: ticketPairs.map((p) => p.projected),
		members: finalMembers,
		boardPosts: boundedPosts,
		redactedBoardPostCount: redacted.redactedBoardPostCount + forceRedactedCount,
		createdAt: asStr(planRow.createdAt ?? planRow.created_at) ?? new Date(0).toISOString(),
		updatedAt: asStr(planRow.updatedAt ?? planRow.updated_at) ?? new Date(0).toISOString(),
	};
}
