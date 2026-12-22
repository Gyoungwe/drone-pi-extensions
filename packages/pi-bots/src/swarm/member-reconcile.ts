import { getRuntimeState } from "../runtime/state.js";
import { listRunRecords } from "../store/runs.js";
import type { RunRecord } from "../types.js";
import { releaseEphemeralMemberTicketsTx } from "./ephemeral-recovery.js";
import type { PlanDb } from "./plan-db.js";
import {
	findActiveBlindTicketsFor,
	type ResearchSwarmMemberSnapshot,
	type ResearchSwarmMemberStatus,
} from "./swarm-board-schema.js";

function terminalStatusFromRun(run: RunRecord): ResearchSwarmMemberStatus | undefined {
	if (run.state === "cancelled" || run.status === "aborted") return "stopped";
	if (run.state === "finished") {
		return run.outcome === "failed" || run.outcome === "stopped_without_report" || run.status === "failed"
			? "failed"
			: "done";
	}
	if (run.status === "completed") return "done";
	if (run.status === "failed") return "failed";
	return undefined;
}

function findLatestMatchingRun(
	member: ResearchSwarmMemberSnapshot,
	runs: readonly RunRecord[],
): RunRecord | undefined {
	if (member.childSessionId) {
		return runs.find((run) => run.sessionId === member.childSessionId);
	}
	const memberSpawnedMs = Date.parse(member.spawnedAt);
	const memberUpdatedMs = Date.parse(member.updatedAt);
	const floorMs = Number.isFinite(memberUpdatedMs)
		? Math.min(memberSpawnedMs, memberUpdatedMs)
		: memberSpawnedMs;
	return runs.find((run) => {
		if (run.to !== member.memberId) return false;
		if (!Number.isFinite(floorMs)) return true;
		const startedMs = Date.parse(run.startedAt);
		return Number.isFinite(startedMs) && startedMs >= floorMs - 1000;
	});
}

/**
 * Reconciles `swarm_members` still marked `working` when `runs.json` already records a terminal
 * status for their latest matching run (fallback for async/timeout or crash gaps).
 */
export function reconcileStaleWorkingMembers(db: PlanDb, planId: string, agentDir?: string): string[] {
	const pendingFinishes = getRuntimeState().pendingMemberFinishes;
	const working = db
		.listMembers(planId)
		.filter((member) => member.status === "working" && !pendingFinishes.has(`${planId}/${member.memberId}`));
	if (working.length === 0) return [];
	const runs = listRunRecords(undefined, agentDir);
	if (runs.length === 0) return [];
	const reconciled: string[] = [];
	const nowIso = new Date().toISOString();
	db.transaction((tx) => {
		const tickets = tx.listTickets(planId);
		for (const snapshot of working) {
			const matched = findLatestMatchingRun(snapshot, runs);
			if (!matched) continue;
			const nextStatus = terminalStatusFromRun(matched);
			if (!nextStatus) continue;
			const current = tx.getMember(planId, snapshot.memberId);
			if (current?.status !== "working") continue;
			if (current.childSessionId && matched.sessionId && current.childSessionId !== matched.sessionId)
				continue;
			tx.putMember(planId, {
				...current,
				status: nextStatus,
				childSessionId: current.childSessionId ?? matched.sessionId,
				updatedAt: nowIso,
				stoppedAt: matched.finishedAt ?? nowIso,
			});
			if (nextStatus === "failed" || nextStatus === "stopped") {
				const activeBlind = findActiveBlindTicketsFor(tickets, current.memberId);
				const isolated = activeBlind.length > 0;
				releaseEphemeralMemberTicketsTx(tx, {
					planId,
					memberId: current.memberId,
					...(current.currentTicketId ? { scopeTicketId: current.currentTicketId } : {}),
					status: nextStatus,
					...(!isolated && matched.summary ? { failNote: matched.summary } : {}),
					now: nowIso,
				});
			}
			reconciled.push(current.memberId);
		}
	});
	return reconciled;
}
