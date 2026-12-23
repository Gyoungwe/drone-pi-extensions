import { canonicalizePathSync } from "@gyoungwe/node-runtime/path-safety";
import type { PlanDb } from "./plan-db.js";
import {
	isTerminalMemberStatus,
	isTicketUnrevealedBlind,
	normalizeKey,
	type ResearchSwarmMemberSnapshot,
} from "./swarm-board-schema.js";
import type { ResearchTicket } from "./ticket-schema.js";

export interface AutoBindTarget {
	readonly planId: string;
	readonly ticketId?: string;
}
export interface AutoBindQuery {
	readonly planId?: string;
	readonly ticketId?: string;
	readonly botId: string;
	readonly cwd: string;
	readonly isChild: boolean;
	readonly excludedByPlan?: ReadonlyMap<string, ReadonlySet<string>>;
}
export type AutoBindResolver = (query: AutoBindQuery) => AutoBindTarget | undefined;
export interface BatchPlanTaskLike {
	bot?: string;
	agent?: string;
	planId?: string;
	ticketId?: string;
	ephemeralRole?: { id?: string; planId?: string; ticketId?: string };
}
const COMPOSITE_TICKET_ID_RE = /^[A-Za-z0-9._-]{1,64}$/u;

export const resolveBuiltMemberId = (built: {
	readonly memberId?: string;
	readonly bot: { readonly id: string };
}): string => built.memberId ?? built.bot.id;

export interface ChildMemberAccessLike {
	readonly isChild: boolean;
	readonly isTainted: boolean;
	readonly isReadOnly: boolean;
	readonly callerBotId: string;
	readonly runCtx?: {
		readonly sessionId?: string;
		readonly attemptId?: string;
		readonly parentTainted?: boolean;
	};
}

export function findChildBoundMember(
	db: Pick<PlanDb, "listMembers">,
	planId: string,
	access: ChildMemberAccessLike,
	options: { readonly ticketId?: string; readonly memberId?: string } = {},
): ResearchSwarmMemberSnapshot | undefined {
	if (!access.isChild) return undefined;
	const sid = access.runCtx?.sessionId;
	if (!sid) return undefined;
	const callerKey = normalizeKey(access.callerBotId);
	return db.listMembers(planId).find((m) => {
		if (m.childSessionId !== sid) return false;
		const selfMatch =
			normalizeKey(m.memberId) === callerKey ||
			Boolean(m.presetBotId && normalizeKey(m.presetBotId) === callerKey);
		if (!selfMatch) return false;
		if (options.memberId && normalizeKey(m.memberId) !== normalizeKey(options.memberId)) return false;
		if (options.ticketId && m.currentTicketId !== options.ticketId) return false;
		return true;
	});
}

export function resolveChildUpdateMemberId(
	db: Pick<PlanDb, "listMembers">,
	planId: string,
	access: ChildMemberAccessLike,
	requestedId: string | undefined,
): string {
	const isPlainCaller = !requestedId || requestedId === access.callerBotId;
	const bound = findChildBoundMember(db, planId, access, isPlainCaller ? {} : { memberId: requestedId });
	if (bound) return bound.memberId;
	if (!isPlainCaller) {
		throw new Error(`Blocked: child session "${access.callerBotId}" cannot update member "${requestedId}".`);
	}
	return access.callerBotId;
}

export function assertTicketMutationAuthorized(
	access: ChildMemberAccessLike,
	db: Pick<PlanDb, "listMembers">,
	planId: string,
	existing: ResearchTicket,
	action: "submit_artifact" | "submit_param_card",
): void {
	if (access.isChild) {
		const ownsDirect = existing.claimedBy === access.callerBotId;
		const boundMember =
			!ownsDirect && existing.claimedBy
				? findChildBoundMember(db, planId, access, {
						ticketId: existing.ticketId,
						memberId: existing.claimedBy,
					})
				: undefined;
		if (!ownsDirect && !boundMember) {
			throw new Error(
				`Blocked: child session "${access.callerBotId}" cannot ${action} for ticket "${existing.ticketId}" claimed by "${existing.claimedBy ?? "unclaimed"}".`,
			);
		}
		if (access.runCtx?.attemptId && existing.attemptId && existing.attemptId !== access.runCtx.attemptId) {
			throw new Error(
				`Blocked: child session attempt "${access.runCtx.attemptId}" does not match ticket "${existing.ticketId}" attempt "${existing.attemptId}".`,
			);
		}
	}
	const isCleanCoord = !access.isChild && !access.isTainted && !access.isReadOnly;
	if (
		!isCleanCoord &&
		db
			.listMembers(planId)
			.some(
				(m) =>
					m.currentTicketId === existing.ticketId &&
					m.autoSettleBlocked === true &&
					!isTerminalMemberStatus(m.status),
			)
	) {
		throw new Error(
			`Blocked: session "${access.callerBotId}" cannot ${action} for review-blocked ticket "${existing.ticketId}".`,
		);
	}
	if (
		((!access.isChild && access.isTainted) || Boolean(access.runCtx?.parentTainted)) &&
		!existing.tainted &&
		!existing.allowTainted
	) {
		throw new Error(
			`Blocked: tainted session "${access.callerBotId}" cannot ${action} for untainted ticket "${existing.ticketId}".`,
		);
	}
}

export function formatCompositeMemberId(botId: string, ticketId?: string): string | undefined {
	const clean = ticketId?.trim();
	if (!clean) return undefined;
	if (!COMPOSITE_TICKET_ID_RE.test(clean)) {
		throw new Error(`Invalid ticketId "${clean}" for composite swarm memberId.`);
	}
	return `${botId}:${clean}`;
}

function matchUniqueReadyTicket(
	tickets: readonly ResearchTicket[],
	botId: string,
	blockedIds: ReadonlySet<string>,
): ResearchTicket | undefined {
	const botKey = normalizeKey(botId);
	if (!botKey) return undefined;
	const eligible = tickets.filter(
		(t) =>
			t.kind === "task" &&
			t.status === "ready" &&
			!t.claimedBy &&
			!isTicketUnrevealedBlind(t) &&
			!blockedIds.has(t.ticketId),
	);
	const exact = eligible.filter((t) => t.botId && normalizeKey(t.botId) === botKey);
	if (exact.length > 0) return exact.length === 1 ? exact[0] : undefined;
	const unassigned = eligible.filter((t) => !t.botId);
	return unassigned.length === 1 ? unassigned[0] : undefined;
}
function resolveSingleActivePlanId(db: PlanDb, cwd: string): string | undefined {
	const trimmed = cwd.trim();
	if (!trimmed) return undefined;
	const canonicalCwd = canonicalizePathSync(trimmed);
	const active = db
		.listPlans()
		.filter(
			(p) => p.status === "active" && p.projectDir && canonicalizePathSync(p.projectDir) === canonicalCwd,
		);
	return active.length === 1 ? active[0]?.planId : undefined;
}
/** Resolves explicit or single-active-plan auto-binding for static bots; fail-closed on ambiguity. */
export function resolveStaticAutoBind(
	query: AutoBindQuery,
	openDb: () => PlanDb,
): AutoBindTarget | undefined {
	const [explicitPlanId, explicitTicketId] = [
		query.planId?.trim() || undefined,
		query.ticketId?.trim() || undefined,
	];
	if (explicitPlanId && explicitTicketId) return { planId: explicitPlanId, ticketId: explicitTicketId };
	if (!explicitPlanId && query.isChild) return undefined;
	const fallback = explicitPlanId ? { planId: explicitPlanId } : undefined;
	let db: PlanDb | undefined;
	try {
		db = openDb();
		const planId = explicitPlanId ?? resolveSingleActivePlanId(db, query.cwd);
		if (!planId || db.getPlan(planId)?.status !== "active") return fallback;
		const blocked = new Set<string>(query.excludedByPlan?.get(planId));
		for (const m of db.listMembers(planId)) {
			if (!isTerminalMemberStatus(m.status) && m.currentTicketId) blocked.add(m.currentTicketId);
		}
		const matched = matchUniqueReadyTicket(db.listTickets(planId), query.botId, blocked);
		return matched ? { planId, ticketId: matched.ticketId } : fallback;
	} catch {
		return fallback;
	} finally {
		db?.close();
	}
}

export function inheritPlanIdOnTasks<T extends BatchPlanTaskLike>(
	tasks: readonly T[],
	topPlanId?: string,
): T[] {
	const trimmed = topPlanId?.trim() || undefined;
	if (!trimmed) return [...tasks];
	return tasks.map((item) => ({
		...item,
		planId: item.planId?.trim() || trimmed,
		...(item.ephemeralRole && !item.ephemeralRole.planId?.trim()
			? { ephemeralRole: { ...item.ephemeralRole, planId: trimmed } }
			: {}),
	}));
}

export function prepareParallelPlanBindings<T extends BatchPlanTaskLike>(options: {
	readonly tasks: readonly T[];
	readonly topPlanId?: string;
	readonly cwd: string;
	readonly isChild: boolean;
	readonly resolveAutoBind?: AutoBindResolver;
}): Array<T & { readonly useCompositeMemberId?: boolean }> {
	const sanitized = options.tasks.map((item) => {
		const { useCompositeMemberId: _ignored, ...rest } = item as T & { useCompositeMemberId?: unknown };
		return rest as T;
	});
	const inherited = inheritPlanIdOnTasks(sanitized, options.topPlanId);
	const usedByPlan = new Map<string, Set<string>>();
	const markUsed = (planId: string, ticketId: string) => {
		const set = usedByPlan.get(planId) ?? new Set<string>();
		set.add(ticketId);
		usedByPlan.set(planId, set);
	};
	for (const item of inherited) {
		if (item.planId?.trim() && item.ticketId?.trim()) markUsed(item.planId.trim(), item.ticketId.trim());
	}
	const trimStr = (v: unknown): string | undefined =>
		typeof v === "string" && v.trim() ? v.trim() : undefined;
	const bound = inherited.map((item) => {
		const botId = !item.ephemeralRole ? (trimStr(item.bot) ?? trimStr(item.agent) ?? "") : "";
		const [p, t] = [trimStr(item.planId), trimStr(item.ticketId)];
		if (!botId || (p && t)) return p && t ? { ...item, planId: p, ticketId: t } : item;
		const res = options.resolveAutoBind?.({
			planId: p,
			ticketId: t,
			botId,
			cwd: options.cwd,
			isChild: options.isChild,
			excludedByPlan: usedByPlan,
		});
		if (!res) return item;
		if (res.ticketId) markUsed(res.planId, res.ticketId);
		return { ...item, planId: res.planId, ...(res.ticketId ? { ticketId: res.ticketId } : {}) };
	});
	const distinct = new Map<string, Set<string>>();
	const taskKey = (item: BatchPlanTaskLike) => {
		if (item.ephemeralRole) return undefined;
		const [p, t, raw] = [
			trimStr(item.planId),
			trimStr(item.ticketId),
			trimStr(item.bot) ?? trimStr(item.agent),
		];
		return p && t && raw ? { key: `${p}\0${normalizeKey(raw)}`, t } : undefined;
	};
	for (const item of bound) {
		const info = taskKey(item);
		if (info) (distinct.get(info.key) ?? distinct.set(info.key, new Set()).get(info.key))?.add(info.t);
	}
	return bound.map((item) => {
		const info = taskKey(item);
		return info && (distinct.get(info.key)?.size ?? 0) >= 2 ? { ...item, useCompositeMemberId: true } : item;
	});
}
