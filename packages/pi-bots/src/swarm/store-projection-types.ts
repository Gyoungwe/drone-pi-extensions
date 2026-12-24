import { basename, dirname, join } from "node:path";
import type { PlanDbBackendKind } from "./plan-db.js";
import {
	asRec,
	asStr,
	canonicalizeProjectDirSync,
	collectStringCandidates,
	foldProjectPathKey,
	isMarkedIsolated,
	normKey,
	type Rec,
	resolveSafeDir,
} from "./store-readonly-io.js";
import type { ResearchSwarmBoardPostRecord, ResearchSwarmMemberSnapshot } from "./swarm-board-schema.js";
import type {
	ArtifactDigest,
	BlindVisibility,
	FrozenParameterCarrier,
	ParameterCard,
	ResearchTicket,
	TicketKind,
	TicketStatus,
} from "./ticket-schema.js";

export type ProjectedPlanStatus = "active" | "completed" | "blocked" | "failed";

export interface PlanOverviewItem {
	readonly planId: string;
	readonly swarmId?: string;
	readonly title: string;
	readonly projectDir?: string;
	readonly projectName?: string;
	readonly sessionId?: string;
	readonly status: ProjectedPlanStatus;
	readonly storageBackend: PlanDbBackendKind;
	readonly ticketCount: number;
	readonly memberCount: number;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface PlanProjectGroup {
	readonly projectDir: string;
	readonly projectName: string;
	readonly updatedAt: string;
	readonly planCount: number;
	readonly plans: readonly PlanOverviewItem[];
}

export interface ProjectedTicketSnapshot {
	readonly ticketId: string;
	readonly planId: string;
	readonly title: string;
	readonly kind: TicketKind;
	readonly status: TicketStatus;
	readonly assigneeBotId?: string;
	readonly claimedBy?: string;
	readonly childSessionId?: string;
	readonly deps: readonly string[];
	readonly artifactDigests: readonly ArtifactDigest[];
	readonly reworkRound: number;
	readonly maxReworkRounds: number;
	readonly blindVisibility: BlindVisibility;
	readonly tainted: boolean;
	readonly taintSources: readonly string[];
	readonly operationId?: string;
	readonly summary?: string;
	readonly retryReason?: string;
	readonly blockerReason?: string;
	readonly pendingParamCard?: ParameterCard;
	readonly frozenPlanRef?: FrozenParameterCarrier;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface ProjectedPlanBoard {
	readonly planId: string;
	readonly swarmId?: string;
	readonly title: string;
	readonly projectDir?: string;
	readonly projectName?: string;
	readonly sessionId?: string;
	readonly status: ProjectedPlanStatus;
	readonly storageBackend: PlanDbBackendKind;
	readonly rootBudgetUsed: number;
	readonly rootBudgetLimit: number;
	readonly tickets: readonly ProjectedTicketSnapshot[];
	readonly members: readonly ResearchSwarmMemberSnapshot[];
	readonly boardPosts: readonly ResearchSwarmBoardPostRecord[];
	readonly redactedBoardPostCount: number;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface ReadGroupedPlansOptions {
	readonly projectDir?: string;
	readonly status?: ProjectedPlanStatus;
	readonly planId?: string;
}

export interface GroupedPlansOverview {
	readonly ok: boolean;
	readonly groups: readonly PlanProjectGroup[];
}

export interface ReadPlanBoardOptions {
	readonly expectedProjectDir?: string;
	readonly authorizedViewerId?: string;
	readonly maxBoardPosts?: number;
}

export interface PlanBoardProjectionResult {
	readonly ok: boolean;
	readonly plan: ProjectedPlanBoard | null;
	readonly projectMismatch?: boolean;
}

export interface ListPlanBoardProjectionsOptions {
	readonly projectDir?: string;
	readonly status?: ProjectedPlanStatus;
	readonly planId?: string;
	readonly authorizedViewerId?: string;
	readonly maxBoardPosts?: number;
}

export interface PlanBoardListResult {
	readonly ok: boolean;
	readonly plans: readonly ProjectedPlanBoard[];
}

export interface ReadIsolatedBlindSessionsOptions {
	readonly projectDir?: string;
	readonly planIds?: readonly string[];
}

export interface IsolatedBlindSessionsResult {
	readonly ok: boolean;
	readonly storageBackend?: PlanDbBackendKind;
	readonly sessionIds: ReadonlySet<string>;
	readonly isolatedPlanIds: ReadonlySet<string>;
	readonly isolatedTicketIdsByPlan: ReadonlyMap<string, ReadonlySet<string>>;
	readonly isolatedAssigneeKeysByPlan: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface NormalizedPlanFilter {
	readonly planId?: string;
	readonly status?: ProjectedPlanStatus;
	readonly hasProjectFilter: boolean;
	readonly targetProject: string | null;
	readonly runsRoot: string | null;
	readonly cache: Map<string, string | null>;
}

export function mapPlanStatus(raw: unknown): ProjectedPlanStatus {
	if (raw === "active" || raw === "completed" || raw === "blocked" || raw === "failed") return raw;
	if (raw === "paused") return "blocked";
	if (raw === "cancelled") return "failed";
	return "active";
}

export function buildPlanFilter(opts?: {
	readonly projectDir?: string;
	readonly status?: ProjectedPlanStatus;
	readonly planId?: string;
}): NormalizedPlanFilter {
	const hasProjectFilter =
		opts !== undefined && Object.hasOwn(opts, "projectDir") && opts.projectDir !== undefined;
	const rawProject = typeof opts?.projectDir === "string" ? opts.projectDir.trim() : "";
	const targetProject = hasProjectFilter ? canonicalizeProjectDirSync(opts?.projectDir) : null;
	const runsRoot = hasProjectFilter && targetProject ? resolveSafeDir(join(rawProject, ".drone-runs")) : null;
	return {
		...(opts?.planId ? { planId: opts.planId } : {}),
		...(opts?.status ? { status: opts.status } : {}),
		hasProjectFilter,
		targetProject,
		runsRoot,
		cache: new Map(),
	};
}

function canonCached(raw: unknown, cache: Map<string, string | null>): string | null {
	if (typeof raw !== "string") return null;
	const hit = cache.get(raw);
	if (hit !== undefined) return hit;
	const value = canonicalizeProjectDirSync(raw);
	cache.set(raw, value);
	return value;
}

export function matchesPlanRow(row: Rec, filter: NormalizedPlanFilter): boolean {
	const planId = asStr(row.planId ?? row.plan_id);
	if (!planId) return false;
	if (filter.hasProjectFilter && !filter.targetProject) return false;
	if (filter.planId && planId !== filter.planId) return false;
	if (filter.status && mapPlanStatus(row.status) !== filter.status) return false;
	if (filter.targetProject) {
		const rawProj = asStr(row.projectDir ?? row.project_dir);
		if (rawProj) return canonCached(rawProj, filter.cache) === filter.targetProject;
		if (planId === "." || planId === ".." || /[/\\]/u.test(planId) || basename(planId) !== planId)
			return false;
		const runDir = filter.runsRoot ? resolveSafeDir(join(filter.runsRoot, planId)) : null;
		return Boolean(filter.runsRoot && runDir && dirname(runDir) === filter.runsRoot);
	}
	return true;
}

export function readPlanMeta(row: Rec, projectDir?: string): { projectName?: string; sessionId?: string } {
	const projectName =
		asStr(row.project_name ?? row.projectName) ?? (projectDir ? basename(projectDir) : undefined);
	const sessionId = asStr(row.root_session_id ?? row.session_id ?? row.rootSessionId ?? row.sessionId);
	return { ...(projectName ? { projectName } : {}), ...(sessionId ? { sessionId } : {}) };
}

export function toOverviewItem(
	row: Rec,
	ticketCount: number,
	memberCount: number,
	storageBackend: PlanDbBackendKind,
): PlanOverviewItem | null {
	const planId = asStr(row.planId ?? row.plan_id);
	if (!planId) return null;
	const swarmId = asStr(row.swarmId ?? row.swarm_id);
	const projectDir = asStr(row.projectDir ?? row.project_dir);
	const { projectName, sessionId } = readPlanMeta(row, projectDir);
	return {
		planId,
		...(swarmId ? { swarmId } : {}),
		title: asStr(row.title) ?? planId,
		...(projectDir ? { projectDir } : {}),
		...(projectName ? { projectName } : {}),
		...(sessionId ? { sessionId } : {}),
		status: mapPlanStatus(row.status),
		storageBackend,
		ticketCount,
		memberCount,
		createdAt: asStr(row.createdAt ?? row.created_at) ?? new Date(0).toISOString(),
		updatedAt: asStr(row.updatedAt ?? row.updated_at) ?? new Date(0).toISOString(),
	};
}

export function groupOverviewItems(items: readonly PlanOverviewItem[]): PlanProjectGroup[] {
	const cache = new Map<string, string | null>();
	const buckets = new Map<string, { projectDir: string; projectName: string; plans: PlanOverviewItem[] }>();
	for (const item of items) {
		const key = item.projectDir
			? (canonCached(item.projectDir, cache) ?? foldProjectPathKey(item.projectDir))
			: "";
		const bucket = buckets.get(key) ?? {
			projectDir: item.projectDir ?? "",
			projectName: item.projectName ?? (item.projectDir ? basename(item.projectDir) : "Unassigned"),
			plans: [],
		};
		bucket.plans.push(item);
		buckets.set(key, bucket);
	}
	return [...buckets.values()]
		.map((bucket) => {
			bucket.plans.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.planId.localeCompare(b.planId));
			const head = bucket.plans[0];
			return {
				projectDir: head?.projectDir ?? bucket.projectDir,
				projectName: head?.projectName ?? bucket.projectName,
				updatedAt: head?.updatedAt ?? new Date(0).toISOString(),
				planCount: bucket.plans.length,
				plans: bucket.plans,
			};
		})
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.projectDir.localeCompare(b.projectDir));
}

function matchesCompoundBlindAssignee(
	memberKeys: readonly string[],
	memberTicketKeys: readonly string[],
	isolatedAssigneeKeys: ReadonlySet<string>,
): boolean {
	for (const mk of memberKeys) {
		if (isolatedAssigneeKeys.has(mk)) return true;
		for (const tk of memberTicketKeys) {
			if (isolatedAssigneeKeys.has(`${mk}:${tk}`)) return true;
		}
		const colonIdx = mk.indexOf(":");
		if (colonIdx > 0 && isolatedAssigneeKeys.has(mk.slice(0, colonIdx))) return true;
	}
	for (const assignee of isolatedAssigneeKeys) {
		const colonIdx = assignee.indexOf(":");
		if (colonIdx <= 0) continue;
		const botPart = assignee.slice(0, colonIdx);
		const ticketPart = assignee.slice(colonIdx + 1);
		if (!botPart || !ticketPart || !memberKeys.includes(botPart)) continue;
		if (memberTicketKeys.length === 0 || memberTicketKeys.includes(ticketPart)) return true;
	}
	return false;
}

export function collectPlanIsolation(
	rawTickets: readonly Rec[],
	rawMembers: readonly Rec[],
): {
	readonly sessionIds: Set<string>;
	readonly ticketIds: Set<string>;
	readonly assigneeKeys: Set<string>;
	readonly isolatedAuthorKeys: Set<string>;
} {
	const sessionIds = new Set<string>();
	const ticketIds = new Set<string>();
	const assigneeKeys = new Set<string>();
	const isolatedAuthorKeys = new Set<string>();
	for (const raw of rawTickets) {
		if (asStr(raw.status) === "done") continue;
		if (normKey(asStr(raw.kind) ?? "") !== "blind_review" && !isMarkedIsolated(raw)) continue;
		for (const tid of collectStringCandidates(raw.ticketId, raw.id, raw.ticket_id))
			ticketIds.add(normKey(tid));
		for (const aid of collectStringCandidates(
			raw.botId,
			raw.assigneeBotId,
			raw.assignee_bot_id,
			raw.claimedBy,
			raw.claimed_by,
		)) {
			const key = normKey(aid);
			assigneeKeys.add(key);
			isolatedAuthorKeys.add(key);
			const colonIdx = key.indexOf(":");
			if (colonIdx > 0) isolatedAuthorKeys.add(key.slice(0, colonIdx));
		}
		for (const sid of collectStringCandidates(raw.childSessionId, raw.child_session_id)) sessionIds.add(sid);
	}
	for (const raw of rawMembers) {
		const memberTicketKeys = collectStringCandidates(raw.currentTicketId, raw.current_ticket_id).map(normKey);
		const memberKeys = collectStringCandidates(
			raw.memberId,
			raw.member_id,
			raw.id,
			raw.presetBotId,
			raw.preset_bot_id,
		).map(normKey);
		const isIso =
			isMarkedIsolated(raw) ||
			memberTicketKeys.some((tid) => ticketIds.has(tid)) ||
			matchesCompoundBlindAssignee(memberKeys, memberTicketKeys, assigneeKeys);
		if (!isIso) continue;
		for (const mid of collectStringCandidates(raw.memberId, raw.member_id, raw.id)) {
			isolatedAuthorKeys.add(normKey(mid));
		}
		for (const sid of collectStringCandidates(raw.childSessionId, raw.child_session_id)) sessionIds.add(sid);
	}
	return { sessionIds, ticketIds, assigneeKeys, isolatedAuthorKeys };
}

export function parseArtifactDigests(raw: unknown): ArtifactDigest[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item) => {
		const rec = asRec(item);
		const path = asStr(rec?.path);
		const sha256 = asStr(rec?.sha256);
		return path && sha256 ? [{ path, sha256 }] : [];
	});
}

export function parseNonEmptyStrings(raw: unknown): string[] {
	return Array.isArray(raw)
		? raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
		: [];
}

export function buildRawTicketForRedact(projected: ProjectedTicketSnapshot): ResearchTicket {
	return {
		ticketId: projected.ticketId,
		planId: projected.planId,
		kind: projected.kind,
		status: projected.status,
		title: projected.title,
		...(projected.assigneeBotId ? { botId: projected.assigneeBotId } : {}),
		...(projected.claimedBy ? { claimedBy: projected.claimedBy } : {}),
		deps: [...projected.deps],
		artifactDigests: [...projected.artifactDigests],
		reworkRound: projected.reworkRound,
		maxReworkRounds: projected.maxReworkRounds,
		blindVisibility: projected.blindVisibility,
		tainted: projected.tainted,
		taintSources: [...projected.taintSources],
		createdAt: projected.createdAt,
		updatedAt: projected.updatedAt,
	};
}

export function isViewerAuthorizedForTicket(
	authorizedViewerId: string | undefined,
	claimedBy: string | undefined,
	assigneeBotId: string | undefined,
): boolean {
	const viewerKey = authorizedViewerId ? normKey(authorizedViewerId) : "";
	if (!viewerKey) return false;
	return claimedBy
		? normKey(claimedBy) === viewerKey
		: Boolean(assigneeBotId && normKey(assigneeBotId) === viewerKey);
}
