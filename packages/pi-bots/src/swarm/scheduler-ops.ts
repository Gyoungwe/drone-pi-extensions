import { digestJson } from "@gyoungwe/node-runtime/digest";
import { Check } from "@gyoungwe/node-runtime/schema";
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
			"botId" | "deps" | "blindVisibility" | "tainted" | "taintSources" | "maxReworkRounds" | "summary"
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

export type SubmitArtifactOptions = {
	summary?: string;
	budgetReserved?: number;
	budgetActual?: number;
	autoCreateBlindReview?: boolean;
	reviewerBotId?: string;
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
		...(i.botId ? { botId: i.botId } : {}),
		...(i.summary ? { summary: i.summary.slice(0, 512) } : {}),
		createdAt: now,
		updatedAt: now,
		...extra,
	};
}

export function completeTicketTx(
	tx: PlanDbTx,
	planId: string,
	id: string,
	patch: Partial<ResearchTicket>,
	now: string,
): ResearchTicket {
	const cur = mustTicket(tx, planId, id);
	if (cur.status === "claimed" || cur.status === "parked")
		s.assertTicketTransition(cur.status, "running", id);
	if (cur.status !== "done") s.assertTicketTransition("running", "done", id);
	return putTicket(tx, cur, { ...patch, status: "done" }, now);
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
			t.kind === "blind_review"
				? !s.isBlindReviewVisibleTo(t, viewerId)
				: t.status !== "done" && t.claimedBy !== viewerId;
		if (!hide) return t;
		const { summary: _s, ...rest } = t;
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
			s.assertTicketTransition(t.status, "ready", t.ticketId);
			const next = putTicket(tx, t, { status: "ready" }, now);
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
	const to = decision === "resume" ? "ready" : "failed";
	s.assertTicketTransition(b.status, to, blockerTicketId);
	const next = putTicket(tx, b, { status: to, summary: summary.slice(0, 512) }, now);
	const p = b.parentTicketId ? tx.getTicket(planId, b.parentTicketId) : undefined;
	if (p?.status === "blocked") {
		s.assertTicketTransition("blocked", to, p.ticketId);
		putTicket(tx, p, { status: to }, now);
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
			const { claimedBy: _c, attemptId: _a, ...rest } = t;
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
