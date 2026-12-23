import { Check } from "@gyoungwe/node-runtime/schema";
import { stripControlAndInvisible } from "@gyoungwe/node-runtime/text-safety";
import { DEFAULT_RUN_BUDGET } from "../types.js";
import {
	RESEARCH_PLAN_ACTIONS,
	RESEARCH_PLAN_PARAMETERS,
	type ResearchPlanAction,
	type ResearchSwarmBoardPostKind,
	type ResearchSwarmMemberStatus,
	SWARM_BOARD_ACTIONS,
	SWARM_BOARD_POST_KINDS,
	SWARM_MEMBER_STATUSES,
	type SwarmBoardAction,
} from "./research-plan-schema.js";
import { type ArtifactDigest, ArtifactDigestSchema, type ResearchTicket } from "./ticket-schema.js";

export {
	RESEARCH_PLAN_ACTIONS,
	RESEARCH_PLAN_PARAMETERS,
	type ResearchPlanAction,
	type ResearchSwarmBoardPostKind,
	type ResearchSwarmMemberStatus,
	SWARM_BOARD_ACTIONS,
	SWARM_BOARD_POST_KINDS,
	SWARM_MEMBER_STATUSES,
	type SwarmBoardAction,
};

export interface ResearchSwarmMemberCapabilities {
	readonly exec: boolean;
	readonly egress: boolean;
}

export interface ResearchSwarmMemberSnapshot {
	readonly memberId: string;
	readonly displayName: string;
	readonly roleSummary: string;
	readonly brief: string;
	readonly ephemeral: boolean;
	readonly presetBotId?: string;
	readonly status: ResearchSwarmMemberStatus;
	readonly capabilities: ResearchSwarmMemberCapabilities;
	readonly model?: string;
	readonly currentTicketId?: string;
	readonly childSessionId?: string;
	readonly dispatchToken?: string;
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
	readonly autoSettleBlocked?: boolean;
	readonly spawnedAt: string;
	readonly updatedAt: string;
	readonly stoppedAt?: string;
}

export interface ResearchSwarmBoardPostRecord {
	readonly seq: number;
	readonly planId: string;
	readonly authorId: string;
	readonly authorName?: string;
	readonly targetIds: readonly string[];
	readonly kind: ResearchSwarmBoardPostKind;
	readonly ticketId?: string;
	readonly text: string;
	readonly artifacts?: readonly ArtifactDigest[];
	readonly isolated?: boolean;
	readonly createdAt: string;
}

export type NewSwarmBoardPostInput = Omit<ResearchSwarmBoardPostRecord, "seq">;

export interface ListSwarmBoardPostsOptions {
	readonly sinceSeq?: number;
	readonly limit?: number;
	readonly includeIsolated?: boolean;
}

export const SWARM_MEMBER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/u;
export const RESERVED_SWARM_MEMBER_IDS = new Set([
	"all",
	"main",
	"coordinator",
	"system",
	"root",
	"user",
	"assistant",
]);

export const MAX_MEMBER_DISPLAY_NAME_CHARS = 80;
export const MAX_MEMBER_ROLE_SUMMARY_CHARS = 200;
export const MAX_MEMBER_BRIEF_CHARS = 2000;
export const MAX_BOARD_POST_TEXT_CHARS = 4000;

export function isValidSwarmMemberId(value: string): boolean {
	if (!SWARM_MEMBER_ID_RE.test(value)) return false;
	return !RESERVED_SWARM_MEMBER_IDS.has(value);
}

export function assertValidSwarmMemberId(raw: string): string {
	const id = raw.trim();
	if (!isValidSwarmMemberId(id)) {
		throw new Error(
			`Invalid swarm memberId "${id}": must match ^[a-z0-9][a-z0-9_-]{0,23}$ and not be a reserved name.`,
		);
	}
	return id;
}

export function isValidMemberStatus(value: unknown): value is ResearchSwarmMemberStatus {
	return typeof value === "string" && (SWARM_MEMBER_STATUSES as readonly string[]).includes(value);
}

export function isValidBoardPostKind(value: unknown): value is ResearchSwarmBoardPostKind {
	return typeof value === "string" && (SWARM_BOARD_POST_KINDS as readonly string[]).includes(value);
}

export function sanitizeSwarmField(raw: string, maxChars: number, singleLine = false): string {
	const stripped = stripControlAndInvisible(raw.replaceAll(/\r\n?|\u2028|\u2029/gu, "\n"));
	const defenced = stripped.replaceAll(/```+/gu, "'''").replaceAll(/~~~+/gu, "---");
	const compact = singleLine ? defenced.replaceAll(/\s+/gu, " ").trim() : defenced.trim();
	if (compact.length <= maxChars) return compact;
	return `${compact.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function parseValidatedArtifacts(raw: unknown): ArtifactDigest[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new Error("Board post artifacts must be an array.");
	const valid: ArtifactDigest[] = [];
	for (const item of raw) {
		if (!Check(ArtifactDigestSchema, item)) {
			throw new Error("Board post contains an invalid ArtifactDigest entry.");
		}
		valid.push(item);
	}
	return valid.length > 0 ? valid : undefined;
}

export function isTicketUnrevealedBlind(
	ticket: Pick<ResearchTicket, "kind" | "blindVisibility" | "status"> | undefined,
): boolean {
	if (!ticket) return false;
	return (
		(ticket.blindVisibility === "isolated" || ticket.kind === "blind_review") && ticket.status !== "done"
	);
}

/** Same normalization the host projection uses to match blind reviewers across case/whitespace variants. */
export function normalizeKey(value: string | undefined): string {
	return (value ?? "").trim().toLowerCase();
}

/** Unrevealed blind tickets whose assignee/claimer matches `memberId` (normalized). */
export function findActiveBlindTicketsFor(
	tickets: readonly ResearchTicket[],
	memberId: string,
): ResearchTicket[] {
	const key = normalizeKey(memberId);
	if (!key) return [];
	return tickets.filter(
		(t) => isTicketUnrevealedBlind(t) && (normalizeKey(t.botId) === key || normalizeKey(t.claimedBy) === key),
	);
}

function isAuthorizedBlindViewer(
	ticket: Pick<ResearchTicket, "claimedBy" | "botId">,
	authorizedViewerId?: string,
): boolean {
	if (!authorizedViewerId) return false;
	if (ticket.claimedBy) return ticket.claimedBy === authorizedViewerId;
	return ticket.botId !== undefined && ticket.botId === authorizedViewerId;
}

/**
 * Resolves the ticket scope of a board post fail-closed: unknown ticketIds are rejected, and a child
 * that is the active reviewer of an unrevealed blind ticket may only post isolated to that ticket.
 */
export function resolveBoardPostScope(
	tickets: readonly ResearchTicket[],
	ticketId: string | undefined,
	childViewerId: string | undefined,
	requestIsolated: boolean,
): { ticketId?: string; isolated: boolean } {
	const linked = ticketId ? tickets.find((t) => t.ticketId === ticketId) : undefined;
	if (ticketId && !linked) throw new Error(`Ticket not found: ${ticketId}`);
	const blind = childViewerId
		? tickets.filter((t) => isTicketUnrevealedBlind(t) && isAuthorizedBlindViewer(t, childViewerId))
		: [];
	if (blind.length === 0) return { ticketId, isolated: requestIsolated || isTicketUnrevealedBlind(linked) };
	if (ticketId && !blind.some((t) => t.ticketId === ticketId)) {
		throw new Error(`Blocked: active blind reviewer "${childViewerId}" may only post to its blind ticket.`);
	}
	const scoped = ticketId ?? (blind.length === 1 ? blind[0]?.ticketId : undefined);
	if (!scoped) throw new Error('Active blind reviewer with several blind tickets must pass "ticketId".');
	return { ticketId: scoped, isolated: true };
}

export interface RedactedBoardSnapshot {
	readonly members: ResearchSwarmMemberSnapshot[];
	readonly posts: ResearchSwarmBoardPostRecord[];
	readonly redactedBoardPostCount: number;
}

/**
 * Fail-closed blind review redaction shared by `research_plan(read_board)` and `/swarm status`.
 * Only an authenticated child session whose botId matches the blind review assignee may see
 * unrevealed isolated posts or the blind reviewer's `childSessionId`.
 */
export function redactBoardSnapshot(
	members: readonly ResearchSwarmMemberSnapshot[],
	posts: readonly ResearchSwarmBoardPostRecord[],
	tickets: readonly ResearchTicket[],
	authorizedViewerId?: string,
): RedactedBoardSnapshot {
	const ticketById = new Map(tickets.map((t) => [t.ticketId, t]));
	let redactedBoardPostCount = 0;
	const visiblePosts: ResearchSwarmBoardPostRecord[] = [];

	for (const post of posts) {
		const linked = post.ticketId ? ticketById.get(post.ticketId) : undefined;
		const postIsIsolated = post.isolated === true;
		const linkedIsUnrevealed = isTicketUnrevealedBlind(linked);

		// Fail closed: a ticketId that does not resolve could be a case/whitespace variant of a blind ticket.
		if (postIsIsolated || (post.ticketId !== undefined && !linked)) {
			if (!linked) {
				redactedBoardPostCount += 1;
				continue;
			}
			if (linked.status !== "done" && !isAuthorizedBlindViewer(linked, authorizedViewerId)) {
				redactedBoardPostCount += 1;
				continue;
			}
		} else if (linkedIsUnrevealed && linked && !isAuthorizedBlindViewer(linked, authorizedViewerId)) {
			redactedBoardPostCount += 1;
			continue;
		}
		visiblePosts.push(post);
	}

	const blindAssignees = new Set<string>();
	for (const t of tickets) {
		if (!isTicketUnrevealedBlind(t)) continue;
		for (const id of [t.botId, t.claimedBy]) if (id) blindAssignees.add(normalizeKey(id));
	}
	const viewerKey = normalizeKey(authorizedViewerId);
	const safeMembers = members.map((member) => {
		if (!member.childSessionId) return member;
		const linked = member.currentTicketId ? ticketById.get(member.currentTicketId) : undefined;
		const ticketHides =
			member.currentTicketId !== undefined &&
			(!linked || (isTicketUnrevealedBlind(linked) && !isAuthorizedBlindViewer(linked, authorizedViewerId)));
		const memberKey = normalizeKey(member.memberId);
		const presetKey = normalizeKey(member.presetBotId);
		const assigneeHides =
			(blindAssignees.has(memberKey) && memberKey !== viewerKey) ||
			(Boolean(presetKey) && blindAssignees.has(presetKey) && presetKey !== viewerKey);
		if (!ticketHides && !assigneeHides) return member;
		const { childSessionId: _hidden, ...rest } = member;
		return rest;
	});

	return { members: safeMembers, posts: visiblePosts, redactedBoardPostCount };
}

export function isTerminalMemberStatus(status: ResearchSwarmMemberStatus): boolean {
	return status === "done" || status === "failed" || status === "stopped";
}

export const STATIC_BOT_CONFLICT_CODE = "PI_BOTS_STATIC_BOT_TICKET_CONFLICT" as const;

export function createStaticBotConflictError(
	message: string,
): Error & { code: typeof STATIC_BOT_CONFLICT_CODE } {
	return Object.assign(new Error(message), { code: STATIC_BOT_CONFLICT_CODE });
}

export function isStaticBotConflictError(error: unknown): boolean {
	return Boolean(
		error && typeof error === "object" && (error as { code?: unknown }).code === STATIC_BOT_CONFLICT_CODE,
	);
}

export const MIN_TOKEN_ROOT_BUDGET_LIMIT = 1000;

export function parseOptionalNonNegativeNumber(raw: unknown, label: string): number | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
		throw new Error(`${label} must be a finite non-negative number.`);
	}
	return raw === 0 ? 0 : raw;
}

export function normalizePlanRootBudgetLimit(
	requested: unknown,
	defaultMaxTokens: number,
): { readonly limit: number; readonly adjustedFrom?: number; readonly note: string } {
	const parsed = parseOptionalNonNegativeNumber(requested, "rootBudgetLimit");
	const validDefault =
		typeof defaultMaxTokens === "number" && Number.isFinite(defaultMaxTokens) && defaultMaxTokens >= 0;
	const fallback = validDefault
		? defaultMaxTokens === 0
			? 0
			: defaultMaxTokens
		: DEFAULT_RUN_BUDGET.maxTokens;
	if (parsed === undefined) return { limit: fallback, note: "" };
	if (parsed === 0 || parsed >= MIN_TOKEN_ROOT_BUDGET_LIMIT) return { limit: parsed, note: "" };
	const lifted = fallback >= MIN_TOKEN_ROOT_BUDGET_LIMIT ? fallback : DEFAULT_RUN_BUDGET.maxTokens;
	const note = ` Adjusted rootBudgetLimit from ${parsed} (<${MIN_TOKEN_ROOT_BUDGET_LIMIT}) to ${lifted} tokens (unit is tokens; 0 = unlimited).`;
	return { limit: lifted, adjustedFrom: parsed, note };
}

export function parseBoardTargetIds(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => sanitizeSwarmField(item, 64, true))
		.filter(Boolean)
		.slice(0, 32);
}
