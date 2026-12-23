import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { canonicalizePathSync } from "@gyoungwe/node-runtime/path-safety";
import * as claims from "./claims.js";
import { buildDeltaFollowUpPayload, type FollowUpDeliveryPayload, type TicketDeltaItem } from "./delivery.js";
import { exportPlanLedgerJsonl } from "./plan-db.js";
import {
	advanceFrontierTx,
	buildPlanSnapshot,
	buildTicket,
	type CreateResearchPlanInput,
	completeTicketTx,
	computeMonotonicTaint,
	defaultFreeze,
	maybeCreateBlindReviewTx,
	mergeTicketTaint,
	mustTicket,
	type PlanSnapshot,
	putTicket,
	recoverTicketsTx,
	reopenDoneTicketTx,
	resolveBlockerTx,
	type SchedulerOptions,
	type SessionTaintInput,
	type SubmitArtifactOptions,
	toDelta,
	validArtifacts,
} from "./scheduler-ops.js";
import {
	executeShiftHandover,
	type ShiftHandoverRequest,
	type ShiftHandoverResult,
} from "./shift-handover.js";
import type { ArtifactDigest, ParameterCard, ResearchPlan, ResearchTicket } from "./ticket-schema.js";
import * as s from "./ticket-schema.js";

export type * from "./scheduler-ops.js";
export class ResearchPlanScheduler {
	readonly #o: SchedulerOptions;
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
		const rawProjectDir = (i.projectDir ?? this.#o.projectDir)?.trim();
		const canonicalProjectDir = rawProjectDir ? canonicalizePathSync(rawProjectDir) : undefined;
		const plan: ResearchPlan = {
			planId: i.planId,
			swarmId: i.swarmId,
			title: i.title,
			...(canonicalProjectDir ? { projectDir: canonicalProjectDir } : {}),
			planHash,
			status: "active",
			rootBudgetLimit: i.rootBudgetLimit,
			rootBudgetUsed: 0,
			rootBudgetReserved: 0,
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
		if (!claimerId.trim() || !attemptId.trim()) throw new Error("claimerId and attemptId are required");
		const { ticket, plan } = this.#o.db.transaction((tx) => {
			const now = this.#iso();
			if (reserve > 0) {
				const budget = claims.reserveBudgetTx(tx, planId, reserve, now);
				if (!budget.ok) {
					throw new Error(
						budget.reason === "plan_not_found"
							? `Plan not found: ${planId}`
							: `Budget exceeded for plan ${planId}: requested=${budget.requested}, used=${budget.used ?? 0}, reserved=${budget.reserved ?? 0}, limit=${budget.limit ?? 0}, remaining=${budget.remaining}`,
					);
				}
			}
			const res = claims.claimReadyTicketTx(tx, planId, ticketId, claimerId, attemptId, now, reserve);
			if (!res.ok) throw new Error(`Unable to claim ${ticketId}: ${res.reason}`);
			return { ticket: res.ticket, plan: tx.getPlan(planId) };
		});
		this.#audit(plan, "ticket.claimed", ticketId, ticket.status);
		return ticket;
	}
	submitParamCard(
		planId: string,
		ticketId: string,
		cardInput: unknown,
		sessionTaint?: SessionTaintInput,
	): ResearchTicket {
		const v = s.validateParameterCard(cardInput);
		if (!v.ok) throw new Error(v.error);
		return this.#o.db.transaction((tx) => {
			const t = mustTicket(tx, planId, ticketId);
			if (t.kind !== "param_card") throw new Error(`${ticketId} is not a param_card`);
			if (t.status !== "parked") s.assertTicketTransition(t.status, "parked", ticketId);
			const taint = mergeTicketTaint(t, sessionTaint);
			return putTicket(
				tx,
				t,
				{
					...taint,
					status: "parked",
					pendingParamCard: v.card,
					summary: `Awaiting freeze: ${v.card.cardId}`,
				},
				this.#iso(),
			);
		});
	}
	async confirmFreezePlan(planId: string, ticketId: string, approvedBy: string, cardOverride?: unknown) {
		const approver = approvedBy.trim();
		if (!approver) throw new Error("approvedBy is required");
		const existing = this.#o.db.getTicket(planId, ticketId);
		if (!existing) throw new Error(`Ticket not found: ${planId}/${ticketId}`);
		if (existing.kind !== "param_card") throw new Error(`${ticketId} is not a param_card`);
		if (existing.status !== "parked") {
			throw new Error(`Parameter card ${ticketId} must be parked before freeze (status=${existing.status})`);
		}
		const v = s.validateParameterCard(cardOverride ?? existing.pendingParamCard);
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
			const cur = mustTicket(tx, planId, ticketId);
			if (cur.kind !== "param_card" || cur.status !== "parked") {
				throw new Error(`Parameter card ${ticketId} is no longer parked for freeze`);
			}
			const { pendingParamCard: _p, ...curWithoutPending } = cur;
			tx.putTicket(curWithoutPending);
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
			const all = tx.listTickets(planId);
			const byId = new Map(all.map((item) => [item.ticketId, item]));
			const ids = all
				.filter((c) => c.deps.includes(ticketId))
				.map((c) => {
					const otherDeps = c.deps
						.filter((depId) => depId !== ticketId)
						.map((depId) => byId.get(depId))
						.filter((dep): dep is ResearchTicket => dep !== undefined);
					const taint = computeMonotonicTaint(c, otherDeps);
					return putTicket(tx, c, { frozenPlanRef: carrier, ...taint }, now).ticketId;
				});
			return { ticket: done, updatedDownstreamIds: ids };
		});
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
		const { ticket, invalidation, blindReviewTicket } = this.#o.db.transaction((tx) => {
			const now = this.#iso();
			const existing = mustTicket(tx, planId, ticketId);
			const taint = mergeTicketTaint(existing, opts.sessionTaint);
			const inv =
				existing.status === "done"
					? claims.invalidateDownstreamOnDigestChangeTx(tx, planId, ticketId, artifacts, now)
					: undefined;
			const done = completeTicketTx(
				tx,
				planId,
				ticketId,
				{
					...taint,
					artifactDigests: [...artifacts],
					...(opts.summary ? { summary: opts.summary.slice(0, 512) } : {}),
				},
				now,
			);
			const reservedToRelease = opts.budgetReserved ?? existing.budgetReserved ?? 0;
			if (opts.budgetActual !== undefined || reservedToRelease > 0) {
				claims.settleBudgetTx(tx, planId, reservedToRelease, opts.budgetActual ?? 0, now);
			}
			const review = maybeCreateBlindReviewTx(tx, planId, ticketId, done, opts, now);
			return { ticket: done, invalidation: inv, blindReviewTicket: review };
		});
		return {
			ticket,
			invalidation,
			blindReviewTicket,
			dispatch: await this.advanceAndDeliver(planId, [toDelta(ticket)]),
		};
	}
	async askQuestion(
		planId: string,
		targetTicketId: string,
		reviewerId: string,
		summary: string,
		sessionTaint?: SessionTaintInput,
	) {
		const outcome = claims.recordReviewQuestionOrRework(
			this.#o.db,
			planId,
			targetTicketId,
			reviewerId,
			summary,
			sessionTaint,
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
		sessionTaint?: SessionTaintInput,
	) {
		const review = this.#o.db.getTicket(planId, reviewTicketId);
		if (review?.kind !== "blind_review")
			throw new Error(`Blind review not found: ${planId}/${reviewTicketId}`);
		if (review.status !== "claimed" && review.status !== "running") {
			throw new Error(
				`Blind review ${reviewTicketId} must be claimed before submission (status=${review.status})`,
			);
		}
		if (verdict === "approve") {
			const digests = artifacts.length
				? artifacts
				: [{ path: `reviews/${reviewTicketId}.json`, sha256: sha256Hex(`${reviewTicketId}:${summary}`) }];
			const reviewTicket = this.#o.db.transaction((tx) => {
				const cur = mustTicket(tx, planId, reviewTicketId);
				const taint = mergeTicketTaint(cur, sessionTaint);
				return completeTicketTx(
					tx,
					planId,
					reviewTicketId,
					{
						...taint,
						blindVisibility: "revealed",
						artifactDigests: [...digests],
						summary: summary.slice(0, 512),
					},
					this.#iso(),
				);
			});
			return { reviewTicket, dispatch: await this.advanceAndDeliver(planId, [toDelta(reviewTicket)]) };
		}
		const targetId = review.parentTicketId ?? review.deps[0];
		if (!targetId) throw new Error(`Blind review ${reviewTicketId} has no target`);
		const rework = await this.askQuestion(planId, targetId, reviewerId, summary, sessionTaint);
		const reviewTicket = this.#o.db.transaction((tx) => {
			const cur = mustTicket(tx, planId, reviewTicketId);
			const nextStatus = rework.escalatedToBlocker ? "blocked" : "invalidated";
			s.assertTicketTransition(cur.status, nextStatus, reviewTicketId);
			const { claimedBy: _c, attemptId: _a, ...rest } = cur;
			const taint = mergeTicketTaint(cur, sessionTaint);
			return putTicket(
				tx,
				rest,
				{ ...taint, status: nextStatus, blindVisibility: "revealed", summary: summary.slice(0, 512) },
				this.#iso(),
			);
		});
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
	async recover(planId: string, viewerId?: string) {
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
		return { ...this.getPlanStatus(planId, viewerId), recoveredTicketIds, dispatch };
	}
	shiftHandover(
		planId: string,
		input: Omit<ShiftHandoverRequest, "db" | "planId" | "now">,
	): ShiftHandoverResult {
		const res = executeShiftHandover({ ...input, db: this.#o.db, planId, now: this.#o.now });
		this.#audit(this.#o.db.getPlan(planId), "ticket.shift_handover", input.ticketId, res.ticket.status);
		return res;
	}
	async advanceAndDeliver(planId: string, extraDeltas: readonly TicketDeltaItem[] = []) {
		const { advanced, plan } = this.#o.db.transaction((tx) => advanceFrontierTx(tx, planId, this.#iso()));
		const deltas = [...extraDeltas, ...advanced.map((t) => toDelta(t, "pending"))];
		const advancedTicketIds = advanced.map((t) => t.ticketId);
		const noop = (skippedDuplicate: boolean) => ({
			advancedTicketIds,
			deliveredPayload: undefined as FollowUpDeliveryPayload | undefined,
			skippedDuplicate,
		});
		if (!deltas.length) return noop(false);
		const payload = buildDeltaFollowUpPayload(planId, deltas);
		const anchorId = deltas[0]?.ticketId ?? planId;
		const intent = claims.recordDeliveryIntent(
			this.#o.db,
			planId,
			anchorId,
			payload.batchId,
			payload.payloadDigest,
		);
		if (intent.duplicate) return noop(true);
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
