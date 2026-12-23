import { digestJson } from "@gyoungwe/node-runtime/digest";
import { Check } from "@gyoungwe/node-runtime/schema";
import type { DeliveryRecord, PlanDb, PlanDbTx } from "./plan-db.js";
import {
	type ArtifactDigest,
	ArtifactDigestSchema,
	assertTicketTransition,
	type ResearchPlan,
	type ResearchTicket,
} from "./ticket-schema.js";

export type ClaimFailureReason = "plan_not_found" | "not_found" | "not_ready" | "deps_incomplete";
export type ClaimTicketResult =
	| { readonly ok: true; readonly ticket: ResearchTicket }
	| { readonly ok: false; readonly reason: ClaimFailureReason; readonly missingDeps?: string[] };
export type BudgetReserveResult =
	| { readonly ok: true; readonly plan: ResearchPlan; readonly remaining: number }
	| {
			readonly ok: false;
			readonly reason: "plan_not_found" | "budget_exceeded";
			readonly remaining: number;
			readonly requested: number;
			readonly used?: number;
			readonly reserved?: number;
			readonly limit?: number;
	  };
export interface BudgetSettleResult {
	readonly ok: boolean;
	readonly exceeded: boolean;
	readonly plan: ResearchPlan;
	readonly remaining: number;
}
export interface DeliveryIntentResult {
	readonly acquired: boolean;
	readonly duplicate: boolean;
	readonly record: DeliveryRecord;
}
export interface InvalidationResult {
	readonly changed: boolean;
	readonly invalidatedTicketIds: string[];
	readonly preservedDoneTicketIds: string[];
}
export interface ReworkOutcome {
	readonly escalatedToBlocker: boolean;
	readonly reworkRound: number;
	readonly targetTicket: ResearchTicket;
	readonly createdTicket: ResearchTicket;
}

const nowIso = (): string => new Date().toISOString();
const assertFiniteNonNegative = (value: number, label: string): void => {
	if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a finite non-negative number`);
};
const hashArtifactDigests = (digests: readonly ArtifactDigest[]): string =>
	digestJson(
		[...digests]
			.map((d) => ({ path: d.path, sha256: d.sha256.toLowerCase() }))
			.sort((a, b) => a.path.localeCompare(b.path) || a.sha256.localeCompare(b.sha256)),
	);

export function claimReadyTicketTx(
	tx: PlanDbTx,
	planId: string,
	ticketId: string,
	claimerId: string,
	attemptId: string,
	now: string,
	budgetReserved = 0,
): ClaimTicketResult {
	if (!tx.getPlan(planId)) return { ok: false, reason: "plan_not_found" };
	const ticket = tx.getTicket(planId, ticketId);
	if (!ticket) return { ok: false, reason: "not_found" };
	if (ticket.status !== "ready") return { ok: false, reason: "not_ready" };
	const missingDeps = ticket.deps.filter((depId) => tx.getTicket(planId, depId)?.status !== "done");
	if (missingDeps.length > 0) return { ok: false, reason: "deps_incomplete", missingDeps };
	assertTicketTransition(ticket.status, "claimed", ticket.ticketId);
	const { budgetReserved: _prevBudget, ...baseTicket } = ticket;
	const updated: ResearchTicket = {
		...baseTicket,
		status: "claimed",
		claimedBy: claimerId,
		attemptId,
		...(budgetReserved > 0 ? { budgetReserved } : {}),
		updatedAt: now,
	};
	tx.putTicket(updated);
	return { ok: true, ticket: updated };
}

export function claimReadyTicket(
	db: PlanDb,
	planId: string,
	ticketId: string,
	claimerId: string,
	attemptId: string,
): ClaimTicketResult {
	if (!claimerId.trim() || !attemptId.trim()) throw new Error("claimerId and attemptId are required");
	return db.transaction((tx) => claimReadyTicketTx(tx, planId, ticketId, claimerId, attemptId, nowIso()));
}

export function reserveBudgetTx(
	tx: PlanDbTx,
	planId: string,
	amount: number,
	now: string,
): BudgetReserveResult {
	assertFiniteNonNegative(amount, "amount");
	const plan = tx.getPlan(planId);
	if (!plan) return { ok: false, reason: "plan_not_found", remaining: 0, requested: amount };
	const used = plan.rootBudgetUsed;
	const reserved = plan.rootBudgetReserved ?? 0;
	const committed = used + reserved;
	const unlimited = plan.rootBudgetLimit === 0;
	const remaining = unlimited ? 0 : Math.max(0, plan.rootBudgetLimit - committed);
	if (!unlimited && committed + amount > plan.rootBudgetLimit) {
		return {
			ok: false,
			reason: "budget_exceeded",
			remaining,
			requested: amount,
			used,
			reserved,
			limit: plan.rootBudgetLimit,
		};
	}
	const updated: ResearchPlan = { ...plan, rootBudgetReserved: reserved + amount, updatedAt: now };
	tx.putPlan(updated);
	return {
		ok: true,
		plan: updated,
		remaining: unlimited
			? 0
			: Math.max(0, updated.rootBudgetLimit - updated.rootBudgetUsed - (updated.rootBudgetReserved ?? 0)),
	};
}

export function reserveBudget(db: PlanDb, planId: string, amount: number): BudgetReserveResult {
	assertFiniteNonNegative(amount, "amount");
	return db.transaction((tx) => reserveBudgetTx(tx, planId, amount, nowIso()));
}

export function settleBudgetTx(
	tx: PlanDbTx,
	planId: string,
	reservedAmount: number,
	actualAmount: number,
	now: string,
): BudgetSettleResult {
	assertFiniteNonNegative(reservedAmount, "reservedAmount");
	assertFiniteNonNegative(actualAmount, "actualAmount");
	const plan = tx.getPlan(planId);
	if (!plan) throw new Error(`Plan not found: ${planId}`);
	const nextReserved = Math.max(0, (plan.rootBudgetReserved ?? 0) - reservedAmount);
	const nextUsed = plan.rootBudgetUsed + actualAmount;
	const updated: ResearchPlan = {
		...plan,
		rootBudgetUsed: nextUsed,
		rootBudgetReserved: nextReserved,
		updatedAt: now,
	};
	tx.putPlan(updated);
	const unlimited = updated.rootBudgetLimit === 0;
	const committed = nextUsed + nextReserved;
	const exceeded = !unlimited && committed > updated.rootBudgetLimit;
	return {
		ok: !exceeded,
		exceeded,
		plan: updated,
		remaining: unlimited ? 0 : Math.max(0, updated.rootBudgetLimit - committed),
	};
}

export function settleBudget(
	db: PlanDb,
	planId: string,
	reservedAmount: number,
	actualAmount: number,
): BudgetSettleResult {
	assertFiniteNonNegative(reservedAmount, "reservedAmount");
	assertFiniteNonNegative(actualAmount, "actualAmount");
	return db.transaction((tx) => settleBudgetTx(tx, planId, reservedAmount, actualAmount, nowIso()));
}

export function releaseTicketReservationTx(
	tx: PlanDbTx,
	planId: string,
	ticket: ResearchTicket,
	now: string,
): ResearchTicket {
	if (ticket.budgetReserved && ticket.budgetReserved > 0) {
		settleBudgetTx(tx, planId, ticket.budgetReserved, 0, now);
	}
	const { budgetReserved: _b, ...clean } = ticket;
	return clean;
}

export function recordDeliveryIntent(
	db: PlanDb,
	planId: string,
	ticketId: string,
	deliveryKey: string,
	payloadDigest: string,
): DeliveryIntentResult {
	if (!deliveryKey.trim() || !payloadDigest.trim()) throw new Error("deliveryKey and payloadDigest required");
	return db.transaction((tx) => {
		if (!tx.getPlan(planId)) throw new Error(`Plan not found: ${planId}`);
		const existing = tx.getDelivery(planId, ticketId, deliveryKey);
		if (existing) return { acquired: false, duplicate: true, record: existing };
		const record: DeliveryRecord = {
			planId,
			ticketId,
			deliveryKey,
			status: "pending",
			attemptCount: 1,
			payloadDigest,
			createdAt: nowIso(),
		};
		tx.putDelivery(record);
		return { acquired: true, duplicate: false, record };
	});
}

export function markDelivered(
	db: PlanDb,
	planId: string,
	ticketId: string,
	deliveryKey: string,
): DeliveryRecord {
	return db.transaction((tx) => {
		const existing = tx.getDelivery(planId, ticketId, deliveryKey);
		if (!existing) throw new Error(`Delivery intent not found: ${planId}/${ticketId}/${deliveryKey}`);
		if (existing.status === "delivered") return existing;
		const updated: DeliveryRecord = { ...existing, status: "delivered", deliveredAt: nowIso() };
		tx.putDelivery(updated);
		return updated;
	});
}

function collectDownstream(allTickets: readonly ResearchTicket[], sourceTicketId: string): Set<string> {
	const dependents = new Map<string, string[]>();
	for (const t of allTickets) {
		for (const dep of t.deps) {
			const list = dependents.get(dep) ?? [];
			list.push(t.ticketId);
			dependents.set(dep, list);
		}
	}
	const affected = new Set<string>();
	const queue = [...(dependents.get(sourceTicketId) ?? [])];
	for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
		if (affected.has(id)) continue;
		affected.add(id);
		for (const child of dependents.get(id) ?? []) if (!affected.has(child)) queue.push(child);
	}
	return affected;
}

export function invalidateDownstreamOnDigestChangeTx(
	tx: PlanDbTx,
	planId: string,
	sourceTicketId: string,
	newArtifactDigests: readonly ArtifactDigest[],
	now: string,
): InvalidationResult {
	for (const entry of newArtifactDigests) {
		if (!Check(ArtifactDigestSchema, entry)) throw new Error(`Invalid ArtifactDigest for ${sourceTicketId}`);
	}
	const source = tx.getTicket(planId, sourceTicketId);
	if (!source) throw new Error(`Ticket not found: ${planId}/${sourceTicketId}`);
	const allTickets = tx.listTickets(planId);
	const unchanged = hashArtifactDigests(source.artifactDigests) === hashArtifactDigests(newArtifactDigests);
	tx.putTicket({ ...source, artifactDigests: [...newArtifactDigests], updatedAt: now });
	const affected = unchanged ? new Set<string>() : collectDownstream(allTickets, sourceTicketId);
	const byId = new Map(allTickets.map((t) => [t.ticketId, t]));
	const invalidatedTicketIds: string[] = [];
	for (const id of affected) {
		const target = byId.get(id);
		if (!target) continue;
		if (target.status !== "invalidated")
			assertTicketTransition(target.status, "invalidated", target.ticketId);
		const released = releaseTicketReservationTx(tx, planId, target, now);
		const { claimedBy: _c, attemptId: _a, frozenPlanRef: _f, pendingParamCard: _p, ...rest } = released;
		tx.putTicket({
			...rest,
			status: "invalidated",
			...(target.kind === "blind_review" ? { blindVisibility: "isolated" as const } : {}),
			updatedAt: now,
		});
		invalidatedTicketIds.push(id);
	}
	if (invalidatedTicketIds.length > 0) {
		const plan = tx.getPlan(planId);
		if (plan?.status === "completed") tx.putPlan({ ...plan, status: "active", updatedAt: now });
	}
	const preservedDoneTicketIds = allTickets
		.filter((t) => t.ticketId !== sourceTicketId && !affected.has(t.ticketId) && t.status === "done")
		.map((t) => t.ticketId);
	return { changed: !unchanged, invalidatedTicketIds, preservedDoneTicketIds };
}

export function invalidateDownstreamOnDigestChange(
	db: PlanDb,
	planId: string,
	sourceTicketId: string,
	newArtifactDigests: readonly ArtifactDigest[],
): InvalidationResult {
	return db.transaction((tx) =>
		invalidateDownstreamOnDigestChangeTx(tx, planId, sourceTicketId, newArtifactDigests, nowIso()),
	);
}

export function recordReviewQuestionOrRework(
	db: PlanDb,
	planId: string,
	targetTicketId: string,
	reviewerId: string,
	questionSummary: string,
	sessionTaint?: { readonly tainted?: boolean; readonly taintSources?: readonly string[] },
): ReworkOutcome {
	const summary = questionSummary.trim().slice(0, 512);
	if (!reviewerId.trim() || !summary) throw new Error("reviewerId and questionSummary are required");
	return db.transaction((tx) => {
		const target = tx.getTicket(planId, targetTicketId);
		if (!target) throw new Error(`Ticket not found: ${planId}/${targetTicketId}`);
		const now = nowIso();
		const nextRound = target.reworkRound + 1;
		const exceeded = nextRound > target.maxReworkRounds;
		const baseTarget = exceeded ? releaseTicketReservationTx(tx, planId, target, now) : target;
		const updatedTarget: ResearchTicket = {
			...baseTarget,
			reworkRound: nextRound,
			status: exceeded ? "blocked" : baseTarget.status,
			updatedAt: now,
		};
		tx.putTicket(updatedTarget);
		const extraTaint =
			sessionTaint?.taintSources?.filter((src) => typeof src === "string" && src.trim().length > 0) ?? [];
		const createdTainted = Boolean(
			target.tainted || target.taintSources.length > 0 || sessionTaint?.tainted || extraTaint.length > 0,
		);
		const createdTaintSources = createdTainted
			? [...new Set<string>([...target.taintSources, ...extraTaint])].slice(0, 128)
			: [];
		const createdTicket: ResearchTicket = {
			ticketId: exceeded ? `${targetTicketId}:blocker-r${nextRound}` : `${targetTicketId}:q${nextRound}`,
			planId,
			kind: exceeded ? "blocker" : "question",
			status: exceeded ? "blocked" : "ready",
			title: exceeded
				? `Rework limit exceeded (${nextRound}/${target.maxReworkRounds}) for ${targetTicketId}`
				: `Review question #${nextRound} for ${targetTicketId} (by ${reviewerId})`,
			deps: [],
			artifactDigests: [],
			reworkRound: nextRound,
			maxReworkRounds: target.maxReworkRounds,
			blindVisibility: "revealed",
			tainted: createdTainted,
			taintSources: createdTaintSources,
			parentTicketId: targetTicketId,
			summary,
			createdAt: now,
			updatedAt: now,
		};
		tx.putTicket(createdTicket);
		return {
			escalatedToBlocker: exceeded,
			reworkRound: nextRound,
			targetTicket: updatedTarget,
			createdTicket,
		};
	});
}
