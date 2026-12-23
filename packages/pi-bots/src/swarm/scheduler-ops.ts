import { digestJson } from "@gyoungwe/node-runtime/digest";
import { Check } from "@gyoungwe/node-runtime/schema";
import { releaseTicketReservationTx, settleBudgetTx } from "./claims.js";
import type { DeliveryTelemetry, FollowUpDeliveryPayload, TicketDeltaItem } from "./delivery.js";
import type { DeliveryRecord, PlanDb, PlanDbTx } from "./plan-db.js";
import type {
	ArtifactDigest,
	FreezePlanLinkInput,
	ParameterCard,
	ResearchPlan,
	ResearchTicket,
} from "./ticket-schema.js";
import * as s from "./ticket-schema.js";

export type FreezePlanBridge = (
	card: ParameterCard,
	ctx: { planId: string; ticketId: string; approvedBy: string },
) => Promise<FreezePlanLinkInput> | FreezePlanLinkInput;

export type DeliveryReceipt = {
	cacheReadInputTokens?: number;
	cacheWriteInputTokens?: number;
	systemPromptHash?: string;
	toolsHash?: string;
};

export type DeliverySink = (
	payload: FollowUpDeliveryPayload,
	targets: readonly string[],
) => Promise<DeliveryReceipt | undefined> | DeliveryReceipt | undefined;

export type CreatePlanTicketInput = Pick<ResearchTicket, "ticketId" | "kind" | "title"> &
	Partial<
		Pick<
			ResearchTicket,
			| "botId"
			| "deps"
			| "blindVisibility"
			| "tainted"
			| "taintSources"
			| "allowTainted"
			| "maxReworkRounds"
			| "summary"
			| "requiresVision"
		>
	>;

export type SchedulerOptions = {
	db: PlanDb;
	projectDir?: string;
	freezePlan?: FreezePlanBridge;
	deliver?: DeliverySink;
	telemetry?: DeliveryTelemetry;
	now?: () => number;
};

export type CreateResearchPlanInput = {
	planId: string;
	swarmId: string;
	title: string;
	projectDir?: string;
	rootBudgetLimit: number;
	tickets: readonly CreatePlanTicketInput[];
};

export type PlanSnapshot = {
	plan: ResearchPlan;
	tickets: ResearchTicket[];
	deliveries: DeliveryRecord[];
	readyTicketIds: string[];
	blockedTicketIds: string[];
	doneTicketIds: string[];
};

export type SessionTaintInput = {
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
};

export type SubmitArtifactOptions = {
	summary?: string;
	budgetReserved?: number;
	budgetActual?: number;
	autoCreateBlindReview?: boolean;
	reviewerBotId?: string;
	sessionTaint?: SessionTaintInput;
};

export const defaultFreeze: FreezePlanBridge = (card, ctx) => ({
	planId: ctx.planId,
	planPath: `.pi/plans/${card.studyId}/${card.cardId}.frozen.json`,
	planSha256: digestJson({ ...ctx, card }),
	plan: { studyId: card.studyId },
});

export function mustTicket(tx: PlanDbTx, planId: string, id: string): ResearchTicket {
	const t = tx.getTicket(planId, id);
	if (!t) throw new Error(`Ticket not found: ${planId}/${id}`);
	return t;
}

export function putTicket(
	tx: PlanDbTx,
	cur: ResearchTicket,
	patch: Partial<ResearchTicket>,
	now: string,
): ResearchTicket {
	const next: ResearchTicket = { ...cur, ...patch, updatedAt: now };
	tx.putTicket(next);
	return next;
}

export const toDelta = (t: ResearchTicket, fromStatus?: ResearchTicket["status"]): TicketDeltaItem => ({
	ticketId: t.ticketId,
	kind: t.kind,
	fromStatus,
	toStatus: t.status,
	reworkRound: t.reworkRound || undefined,
	artifactCount: t.artifactDigests.length || undefined,
	tainted: t.tainted || undefined,
	summary: t.summary,
});

export const validArtifacts = (d: readonly ArtifactDigest[]): boolean =>
	d.length > 0 && d.every((e) => Check(s.ArtifactDigestSchema, e));

export function buildTicket(
	planId: string,
	now: string,
	i: CreatePlanTicketInput,
	extra?: Partial<ResearchTicket>,
): ResearchTicket {
	return {
		ticketId: i.ticketId,
		planId,
		kind: i.kind,
		status: i.deps?.length ? "pending" : "ready",
		title: i.title,
		deps: [...(i.deps ?? [])],
		artifactDigests: [],
		reworkRound: 0,
		maxReworkRounds: i.maxReworkRounds ?? s.DEFAULT_MAX_REWORK_ROUNDS,
		blindVisibility: i.blindVisibility ?? (i.kind === "blind_review" ? "isolated" : "revealed"),
		tainted: Boolean(i.tainted),
		taintSources: i.tainted ? [...(i.taintSources ?? [])] : [],
		...(i.allowTainted ? { allowTainted: true } : {}),
		...(i.botId ? { botId: i.botId } : {}),
		...(i.summary ? { summary: i.summary.slice(0, 512) } : {}),
		...(i.requiresVision ? { requiresVision: true } : {}),
		createdAt: now,
		updatedAt: now,
		...extra,
	};
}

export function mergeTicketTaint(
	ticket: Pick<ResearchTicket, "tainted" | "taintSources">,
	sessionTaint?: SessionTaintInput,
): { readonly tainted: boolean; readonly taintSources: string[] } {
	const extraSources =
		sessionTaint?.taintSources?.filter((src) => typeof src === "string" && src.trim().length > 0) ?? [];
	const tainted = Boolean(
		ticket.tainted || ticket.taintSources.length > 0 || sessionTaint?.tainted || extraSources.length > 0,
	);
	if (!tainted) return { tainted: false, taintSources: [] };
	const sources = new Set<string>([...ticket.taintSources, ...extraSources]);
	return { tainted: true, taintSources: [...sources].slice(0, 128) };
}

export function computeMonotonicTaint(
	ticket: Pick<ResearchTicket, "tainted" | "taintSources">,
	depTickets: readonly ResearchTicket[],
): { readonly tainted: boolean; readonly taintSources: string[] } {
	let tainted = ticket.tainted || ticket.taintSources.length > 0;
	const sources = new Set<string>(ticket.taintSources);
	for (const dep of depTickets) {
		if (dep.kind === "param_card" && dep.status === "done" && dep.frozenPlanRef && !dep.tainted) {
			continue;
		}
		if (dep.tainted || dep.taintSources.length > 0) {
			tainted = true;
			if (dep.taintSources.length > 0) {
				for (const src of dep.taintSources) sources.add(src);
			} else {
				sources.add(`ticket:${dep.ticketId}`);
			}
		}
	}
	return { tainted, taintSources: tainted ? [...sources].slice(0, 128) : [] };
}

export function completeTicketTx(
	tx: PlanDbTx,
	planId: string,
	id: string,
	patch: Partial<ResearchTicket>,
	now: string,
	budgetActual?: number,
): ResearchTicket {
	const cur = mustTicket(tx, planId, id);
	if (cur.status === "claimed" || cur.status === "parked") {
		s.assertTicketTransition(cur.status, "running", id);
		s.assertTicketTransition("running", "done", id);
	} else if (cur.status !== "done") {
		s.assertTicketTransition(cur.status, "done", id);
	}
	const reserved = cur.budgetReserved ?? 0;
	if (budgetActual !== undefined || reserved > 0) {
		settleBudgetTx(tx, planId, reserved, budgetActual ?? 0, now);
	}
	const { budgetReserved: _b, ...clean } = cur;
	return putTicket(tx, clean, { ...patch, status: "done" }, now);
}

export function buildPlanSnapshot(
	plan: ResearchPlan,
	rawTickets: ResearchTicket[],
	deliveries: DeliveryRecord[],
	viewerId?: string,
): PlanSnapshot {
	const tickets = rawTickets.map((t) => {
		if (!viewerId || t.blindVisibility !== "isolated") return t;
		const hide =
			t.kind === "blind_review" ? !s.isBlindReviewVisibleTo(t, viewerId) : t.claimedBy !== viewerId;
		if (!hide) return t;
		const { summary: _s, pendingParamCard: _p, frozenPlanRef: _f, ...rest } = t;
		return { ...rest, artifactDigests: [] };
	});
	const ids = (st: ResearchTicket["status"]) => tickets.filter((t) => t.status === st).map((t) => t.ticketId);
	return {
		plan,
		tickets,
		deliveries,
		readyTicketIds: ids("ready"),
		blockedTicketIds: ids("blocked"),
		doneTicketIds: ids("done"),
	};
}

export function advanceFrontierTx(tx: PlanDbTx, planId: string, now: string) {
	const cur = tx.getPlan(planId);
	if (!cur) throw new Error(`Plan not found: ${planId}`);
	const list = tx.listTickets(planId);
	const byId = new Map(list.map((t) => [t.ticketId, t]));
	const hasDependents = new Set<string>();
	for (const t of list) for (const depId of t.deps) hasDependents.add(depId);
	for (const t of list) {
		if (
			t.kind === "task" &&
			t.status === "done" &&
			t.blindVisibility === "isolated" &&
			!hasDependents.has(t.ticketId)
		) {
			const revealed = putTicket(tx, t, { blindVisibility: "revealed" }, now);
			byId.set(revealed.ticketId, revealed);
		}
	}
	const depsDone = (t: ResearchTicket) =>
		t.deps.every((id) => {
			const d = byId.get(id);
			return Boolean(
				d?.status === "done" &&
					validArtifacts(d.artifactDigests) &&
					(d.kind !== "param_card" || d.frozenPlanRef),
			);
		});
	const advanced = list
		.filter((t) => (t.status === "pending" || t.status === "invalidated") && depsDone(t))
		.map((t) => {
			const depTickets: ResearchTicket[] = [];
			for (const depId of t.deps) {
				const dep = byId.get(depId);
				if (!dep) continue;
				const currentDep =
					dep.blindVisibility === "isolated" ? putTicket(tx, dep, { blindVisibility: "revealed" }, now) : dep;
				byId.set(currentDep.ticketId, currentDep);
				depTickets.push(currentDep);
			}
			s.assertTicketTransition(t.status, "ready", t.ticketId);
			const taint = computeMonotonicTaint(t, depTickets);
			const next = putTicket(tx, t, { status: "ready", ...taint }, now);
			byId.set(next.ticketId, next);
			return next;
		});
	const primary = [...byId.values()].filter((t) => t.kind !== "question" && t.kind !== "blocker");
	if (primary.length && primary.every((t) => t.status === "done") && cur.status === "active") {
		tx.putPlan({ ...cur, status: "completed", updatedAt: now });
	}
	return { advanced, plan: tx.getPlan(planId) ?? cur };
}

export function resolveBlockerTx(
	tx: PlanDbTx,
	planId: string,
	blockerTicketId: string,
	decision: "resume" | "cancel",
	summary: string,
	now: string,
): ResearchTicket {
	const b = mustTicket(tx, planId, blockerTicketId);
	if (b.kind !== "blocker") throw new Error(`Ticket ${blockerTicketId} is not a blocker`);
	if (b.status !== "blocked")
		throw new Error(`Blocker ${blockerTicketId} is not blocked (status=${b.status})`);
	const to = decision === "resume" ? "ready" : "failed";
	s.assertTicketTransition(b.status, to, blockerTicketId);
	const next = putTicket(tx, b, { status: to, summary: summary.slice(0, 512) }, now);
	const p = b.parentTicketId ? tx.getTicket(planId, b.parentTicketId) : undefined;
	if (p?.status === "blocked") {
		s.assertTicketTransition("blocked", to, p.ticketId);
		putTicket(tx, releaseTicketReservationTx(tx, planId, p, now), { status: to }, now);
		if (decision === "resume") {
			for (const t of tx.listTickets(planId)) {
				if (
					t.kind === "blind_review" &&
					t.status === "blocked" &&
					(t.parentTicketId === p.ticketId || t.deps.includes(p.ticketId))
				) {
					s.assertTicketTransition("blocked", "invalidated", t.ticketId);
					const { claimedBy: _c, attemptId: _a, ...rest } = releaseTicketReservationTx(tx, planId, t, now);
					putTicket(tx, rest, { status: "invalidated", blindVisibility: "isolated" }, now);
				}
			}
		}
	}
	return next;
}

export function recoverTicketsTx(tx: PlanDbTx, planId: string, now: string): string[] {
	if (!tx.getPlan(planId)) throw new Error(`Plan not found: ${planId}`);
	return tx
		.listTickets(planId)
		.filter((t) => t.status === "claimed" || t.status === "running")
		.map((t) => {
			if (t.status === "running") s.assertTicketTransition("running", "parked", t.ticketId);
			s.assertTicketTransition(t.status === "running" ? "parked" : "claimed", "ready", t.ticketId);
			const { claimedBy: _c, attemptId: _a, ...rest } = releaseTicketReservationTx(tx, planId, t, now);
			return putTicket(tx, rest, { status: "ready" }, now).ticketId;
		});
}

export function reopenDoneTicketTx(tx: PlanDbTx, planId: string, ticketId: string, now: string): void {
	const cur = tx.getTicket(planId, ticketId);
	if (cur?.status !== "done") return;
	s.assertTicketTransition("done", "invalidated", ticketId);
	s.assertTicketTransition("invalidated", "ready", ticketId);
	const { claimedBy: _c, attemptId: _a, ...rest } = cur;
	putTicket(tx, rest, { status: "ready" }, now);
}

export function maybeCreateBlindReviewTx(
	tx: PlanDbTx,
	planId: string,
	ticketId: string,
	done: ResearchTicket,
	opts: SubmitArtifactOptions,
	now: string,
): ResearchTicket | undefined {
	const rid = `${ticketId}:blind_review`;
	if (done.kind !== "task" || !opts.autoCreateBlindReview || tx.getTicket(planId, rid)) return undefined;
	const review = buildTicket(
		planId,
		now,
		{
			ticketId: rid,
			kind: "blind_review",
			title: `Blind review: ${ticketId}`,
			botId: opts.reviewerBotId,
			deps: [ticketId],
			blindVisibility: "isolated",
			maxReworkRounds: done.maxReworkRounds,
			tainted: done.tainted,
			taintSources: [...done.taintSources],
		},
		{ parentTicketId: ticketId },
	);
	tx.putTicket(review);
	return review;
}
