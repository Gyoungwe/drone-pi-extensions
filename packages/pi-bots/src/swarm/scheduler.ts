import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import * as claims from "./claims.js";
import { buildDeltaFollowUpPayload, type FollowUpDeliveryPayload, type TicketDeltaItem } from "./delivery.js";
import { exportPlanLedgerJsonl } from "./plan-db.js";
import {
	advanceFrontierTx,
	buildPlanSnapshot,
	buildTicket,
	type CreateResearchPlanInput,
	completeTicketTx,
	defaultFreeze,
	mustTicket,
	type PlanSnapshot,
	putTicket,
	recoverTicketsTx,
	reopenDoneTicketTx,
	resolveBlockerTx,
	type SchedulerOptions,
	type SubmitArtifactOptions,
	toDelta,
	validArtifacts,
} from "./scheduler-ops.js";
import type { ArtifactDigest, ParameterCard, ResearchPlan, ResearchTicket } from "./ticket-schema.js";
import * as s from "./ticket-schema.js";

export type * from "./scheduler-ops.js";

export class ResearchPlanScheduler {
	readonly #o: SchedulerOptions;
	readonly #pending = new Map<string, ParameterCard>();
	constructor(opts: SchedulerOptions) {
		this.#o = opts;
	}
	#now = () => (this.#o.now ? this.#o.now() : Date.now());
	#iso = () => new Date(this.#now()).toISOString();
	#audit = (p: ResearchPlan | undefined, event: string, ticketId?: string, status?: string) => {
		if (this.#o.projectDir && p) {
			exportPlanLedgerJsonl(this.#o.projectDir, p.swarmId, {
				event,
				planId: p.planId,
				ticketId,
				status,
				exportedAt: this.#iso(),
			});
		}
	};

	createPlan(i: CreateResearchPlanInput): PlanSnapshot {
		const norm = i.tickets.map((t) => ({ ticketId: t.ticketId, kind: t.kind, deps: [...(t.deps ?? [])] }));
		const dag = s.validateTicketDag(norm);
		if (!dag.ok) throw new Error(dag.error ?? "Invalid DAG");
		const planHash = s.computePlanHash(norm);
		const now = this.#iso();
		const plan: ResearchPlan = {
			planId: i.planId,
			swarmId: i.swarmId,
			title: i.title,
			planHash,
			status: "active",
			rootBudgetLimit: i.rootBudgetLimit,
			rootBudgetUsed: 0,
			createdAt: now,
			updatedAt: now,
		};
		const tickets = i.tickets.map((t) =>
			buildTicket(
				i.planId,
				now,
				t,
				t.kind === "task" ? { operationId: s.computeOperationId(t.ticketId, planHash) } : undefined,
			),
		);
		this.#o.db.createPlan(plan, tickets);
		this.#audit(plan, "plan.created", undefined, "active");
		return this.getPlanStatus(i.planId);
	}

	getPlanStatus(planId: string, viewerId?: string): PlanSnapshot {
		const plan = this.#o.db.getPlan(planId);
		if (!plan) throw new Error(`Plan not found: ${planId}`);
		return buildPlanSnapshot(
			plan,
			this.#o.db.listTickets(planId),
			this.#o.db.listDeliveries(planId),
			viewerId,
		);
	}

	claimTicket(planId: string, ticketId: string, claimerId: string, attemptId: string, reserve = 0) {
		if (reserve > 0 && !claims.reserveBudget(this.#o.db, planId, reserve).ok)
			throw new Error("Budget exceeded");
		const res = claims.claimReadyTicket(this.#o.db, planId, ticketId, claimerId, attemptId);
		if (!res.ok) {
			if (reserve > 0) claims.settleBudget(this.#o.db, planId, reserve, 0);
			throw new Error(`Unable to claim ${ticketId}: ${res.reason}`);
		}
		this.#audit(this.#o.db.getPlan(planId), "ticket.claimed", ticketId, res.ticket.status);
		return res.ticket;
	}

	submitParamCard(planId: string, ticketId: string, cardInput: unknown): ResearchTicket {
		const v = s.validateParameterCard(cardInput);
		if (!v.ok) throw new Error(v.error);
		this.#pending.set(`${planId}\0${ticketId}`, v.card);
		return this.#o.db.transaction((tx) => {
			const t = mustTicket(tx, planId, ticketId);
			if (t.kind !== "param_card") throw new Error(`${ticketId} is not a param_card`);
			if (t.status !== "parked") s.assertTicketTransition(t.status, "parked", ticketId);
			return putTicket(
				tx,
				t,
				{ status: "parked", summary: `Awaiting freeze: ${v.card.cardId}` },
				this.#iso(),
			);
		});
	}

	async confirmFreezePlan(planId: string, ticketId: string, approvedBy: string, cardOverride?: unknown) {
		const approver = approvedBy.trim();
		if (!approver) throw new Error("approvedBy is required");
		const key = `${planId}\0${ticketId}`;
		const v = s.validateParameterCard(cardOverride ?? this.#pending.get(key));
		if (!v.ok) throw new Error(v.error);
		const approved: ParameterCard = { ...v.card, approvedBy: approver, approvedAt: this.#iso() };
		const freeze = await (this.#o.freezePlan ?? defaultFreeze)(approved, {
			planId,
			ticketId,
			approvedBy: approver,
		});
		const carrier = s.buildUntaintedFrozenCarrier(approved, freeze);
		const { ticket, updatedDownstreamIds } = this.#o.db.transaction((tx) => {
			const now = this.#iso();
			const done = completeTicketTx(
				tx,
				planId,
				ticketId,
				{
					tainted: false,
					taintSources: [],
					frozenPlanRef: carrier,
					artifactDigests: [{ path: carrier.planPath, sha256: carrier.planSha256 }],
					summary: `Frozen ${carrier.planId}`,
				},
				now,
			);
			const ids = tx
				.listTickets(planId)
				.filter((c) => c.deps.includes(ticketId))
				.map(
					(c) => putTicket(tx, c, { frozenPlanRef: carrier, tainted: false, taintSources: [] }, now).ticketId,
				);
			return { ticket: done, updatedDownstreamIds: ids };
		});
		this.#pending.delete(key);
		return {
			ticket,
			carrier,
			updatedDownstreamIds,
			dispatch: await this.advanceAndDeliver(planId, [toDelta(ticket, "parked")]),
		};
	}

	async submitArtifact(
		planId: string,
		ticketId: string,
		artifacts: readonly ArtifactDigest[],
		opts: SubmitArtifactOptions = {},
	) {
		if (!validArtifacts(artifacts)) throw new Error(`Valid artifact manifest required for ${ticketId}`);
		if (opts.budgetActual !== undefined)
			claims.settleBudget(this.#o.db, planId, opts.budgetReserved ?? 0, opts.budgetActual);
		const existing = this.#o.db.getTicket(planId, ticketId);
		if (!existing) throw new Error(`Ticket not found: ${planId}/${ticketId}`);
		const invalidation =
			existing.status === "done"
				? claims.invalidateDownstreamOnDigestChange(this.#o.db, planId, ticketId, artifacts)
				: undefined;
		const { ticket, blindReviewTicket } = this.#o.db.transaction((tx) => {
			const now = this.#iso();
			const done = completeTicketTx(
				tx,
				planId,
				ticketId,
				{ artifactDigests: [...artifacts], ...(opts.summary ? { summary: opts.summary.slice(0, 512) } : {}) },
				now,
			);
			const rid = `${ticketId}:blind_review`;
			const review =
				done.kind === "task" && opts.autoCreateBlindReview && !tx.getTicket(planId, rid)
					? buildTicket(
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
							},
							{ parentTicketId: ticketId },
						)
					: undefined;
			if (review) tx.putTicket(review);
			return { ticket: done, blindReviewTicket: review };
		});
		return {
			ticket,
			invalidation,
			blindReviewTicket,
			dispatch: await this.advanceAndDeliver(planId, [toDelta(ticket)]),
		};
	}

	async askQuestion(planId: string, targetTicketId: string, reviewerId: string, summary: string) {
		const outcome = claims.recordReviewQuestionOrRework(
			this.#o.db,
			planId,
			targetTicketId,
			reviewerId,
			summary,
		);
		if (!outcome.escalatedToBlocker && outcome.targetTicket.status === "done") {
			this.#o.db.transaction((tx) => reopenDoneTicketTx(tx, planId, targetTicketId, this.#iso()));
		}
		return { ...outcome, dispatch: await this.advanceAndDeliver(planId, [toDelta(outcome.createdTicket)]) };
	}

	async submitReview(
		planId: string,
		reviewTicketId: string,
		reviewerId: string,
		verdict: "approve" | "request_changes",
		summary: string,
		artifacts: readonly ArtifactDigest[] = [],
	) {
		const review = this.#o.db.getTicket(planId, reviewTicketId);
		if (review?.kind !== "blind_review")
			throw new Error(`Blind review not found: ${planId}/${reviewTicketId}`);
		if (verdict === "approve") {
			const digests = artifacts.length
				? artifacts
				: [{ path: `reviews/${reviewTicketId}.json`, sha256: sha256Hex(`${reviewTicketId}:${summary}`) }];
			const reviewTicket = this.#o.db.transaction((tx) =>
				completeTicketTx(
					tx,
					planId,
					reviewTicketId,
					{ blindVisibility: "revealed", artifactDigests: [...digests], summary: summary.slice(0, 512) },
					this.#iso(),
				),
			);
			return { reviewTicket, dispatch: await this.advanceAndDeliver(planId, [toDelta(reviewTicket)]) };
		}
		const targetId = review.parentTicketId ?? review.deps[0];
		if (!targetId) throw new Error(`Blind review ${reviewTicketId} has no target`);
		const rework = await this.askQuestion(planId, targetId, reviewerId, summary);
		const reviewTicket = this.#o.db.transaction((tx) =>
			putTicket(
				tx,
				mustTicket(tx, planId, reviewTicketId),
				{
					status: rework.escalatedToBlocker ? "blocked" : "invalidated",
					blindVisibility: "revealed",
					summary: summary.slice(0, 512),
				},
				this.#iso(),
			),
		);
		return { reviewTicket, rework, dispatch: rework.dispatch };
	}

	async resolveBlocker(
		planId: string,
		blockerTicketId: string,
		decision: "resume" | "cancel",
		summary: string,
	) {
		const ticket = this.#o.db.transaction((tx) =>
			resolveBlockerTx(tx, planId, blockerTicketId, decision, summary, this.#iso()),
		);
		return { ticket, dispatch: await this.advanceAndDeliver(planId, [toDelta(ticket, "blocked")]) };
	}

	async recover(planId: string) {
		const recoveredTicketIds = this.#o.db.transaction((tx) => recoverTicketsTx(tx, planId, this.#iso()));
		const dispatch = await this.advanceAndDeliver(
			planId,
			recoveredTicketIds.map((ticketId) => ({
				ticketId,
				kind: "task" as const,
				toStatus: "ready" as const,
				summary: "Recovered",
			})),
		);
		return { ...this.getPlanStatus(planId), recoveredTicketIds, dispatch };
	}

	async advanceAndDeliver(planId: string, extraDeltas: readonly TicketDeltaItem[] = []) {
		const { advanced, plan } = this.#o.db.transaction((tx) => advanceFrontierTx(tx, planId, this.#iso()));
		const deltas = [...extraDeltas, ...advanced.map((t) => toDelta(t, "pending"))];
		const advancedTicketIds = advanced.map((t) => t.ticketId);
		if (!deltas.length)
			return {
				advancedTicketIds,
				deliveredPayload: undefined as FollowUpDeliveryPayload | undefined,
				skippedDuplicate: false,
			};
		const payload = buildDeltaFollowUpPayload(planId, deltas);
		const anchorId = deltas[0]?.ticketId ?? planId;
		if (
			claims.recordDeliveryIntent(this.#o.db, planId, anchorId, payload.batchId, payload.payloadDigest)
				.duplicate
		) {
			return {
				advancedTicketIds,
				deliveredPayload: undefined as FollowUpDeliveryPayload | undefined,
				skippedDuplicate: true,
			};
		}
		const r = this.#o.deliver ? await this.#o.deliver(payload, advancedTicketIds) : undefined;
		claims.markDelivered(this.#o.db, planId, anchorId, payload.batchId);
		this.#o.telemetry?.record({
			batchId: payload.batchId,
			planId,
			sentAtMs: this.#now(),
			charLength: payload.content.length,
			itemCount: payload.itemCount,
			truncated: payload.truncated,
			cacheReadInputTokens: r?.cacheReadInputTokens ?? 0,
			cacheWriteInputTokens: r?.cacheWriteInputTokens ?? 0,
			...r,
		});
		this.#audit(plan, "delta.delivered", anchorId, "delivered");
		return {
			advancedTicketIds,
			deliveredPayload: payload as FollowUpDeliveryPayload | undefined,
			skippedDuplicate: false,
		};
	}
}
