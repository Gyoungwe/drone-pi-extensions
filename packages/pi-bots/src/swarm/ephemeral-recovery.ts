import type { PlanDbTx } from "./plan-db-jsonl.js";
import { putTicket } from "./scheduler-ops.js";
import { assertTicketTransition, type ResearchTicket } from "./ticket-schema.js";

export type EphemeralTerminalStatus = "failed" | "stopped";

function isHeldBy(ticket: ResearchTicket, memberId: string, scopeTicketId?: string): boolean {
	if (ticket.status !== "claimed" && ticket.status !== "running") return false;
	if (ticket.claimedBy) return ticket.claimedBy === memberId;
	return ticket.ticketId === scopeTicketId;
}

/**
 * Must run inside the same transaction as the member status write, so a crashed or aborted
 * ephemeral member never leaves its claimed/running steps stuck. Aborted members release the step
 * back to `ready` (via `parked`, as recoverTicketsTx does); failed members mark it `failed`.
 */
export function releaseEphemeralMemberTicketsTx(
	tx: PlanDbTx,
	input: {
		planId: string;
		memberId: string;
		scopeTicketId?: string;
		status: EphemeralTerminalStatus;
		failNote?: string;
		now: string;
	},
): string[] {
	const held = tx.listTickets(input.planId).filter((t) => isHeldBy(t, input.memberId, input.scopeTicketId));
	for (const ticket of held) {
		if (input.status === "failed") {
			assertTicketTransition(ticket.status, "failed", ticket.ticketId);
			const summary = input.failNote ? input.failNote.slice(0, 512) : ticket.summary;
			putTicket(tx, ticket, { status: "failed", ...(summary ? { summary } : {}) }, input.now);
			continue;
		}
		if (ticket.status === "running") assertTicketTransition("running", "parked", ticket.ticketId);
		assertTicketTransition(ticket.status === "running" ? "parked" : "claimed", "ready", ticket.ticketId);
		const { claimedBy: _c, attemptId: _a, ...released } = ticket;
		putTicket(tx, released, { status: "ready" }, input.now);
	}
	return held.map((t) => t.ticketId);
}
