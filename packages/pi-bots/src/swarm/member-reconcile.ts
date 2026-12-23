import { canonicalizePathSync, canonicalWorkspaceId } from "@gyoungwe/node-runtime/path-safety";
import { listLiveDispatches } from "../runtime/dispatch-coordinator.js";
import { getRuntimeState } from "../runtime/state.js";
import { listRunRecords } from "../store/runs.js";
import type { RunRecord } from "../types.js";
import { isMemberScopeIsolatedTx, releaseEphemeralMemberTicketsTx } from "./ephemeral-recovery.js";
import {
	mergeSessionTaint,
	reconcilePlanTerminalStateTx,
	settleEphemeralTicketDoneTx,
} from "./member-ticket-settle.js";
import type { PlanDb, PlanDbTx } from "./plan-db.js";
import {
	normalizeKey,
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

function workspaceId(dir?: string): string | undefined {
	const trimmed = dir?.trim();
	return trimmed ? canonicalWorkspaceId(canonicalizePathSync(trimmed)) : undefined;
}

function matchesPlanScope(run: RunRecord, planId: string, planWorkspaceId?: string): boolean {
	if (run.planId) return run.planId === planId;
	if (!planWorkspaceId) return true;
	const runWs = workspaceId(run.workspace ?? run.cwd);
	return runWs === planWorkspaceId;
}

function matchesMemberRunTarget(member: ResearchSwarmMemberSnapshot, runTo: string): boolean {
	const toKey = normalizeKey(runTo);
	if (toKey === normalizeKey(member.memberId)) return true;
	return Boolean(
		member.presetBotId &&
			toKey === normalizeKey(member.presetBotId) &&
			(member.dispatchToken || member.childSessionId),
	);
}

function hasLiveRunningDispatch(member: ResearchSwarmMemberSnapshot, planId: string): boolean {
	return listLiveDispatches().some((live) => {
		if (live.record.state !== "running") return false;
		if (!matchesMemberRunTarget(member, live.record.to)) return false;
		if (member.dispatchToken && live.record.dispatchToken) {
			return live.record.dispatchToken === member.dispatchToken;
		}
		if (member.childSessionId) return live.record.sessionId === member.childSessionId;
		return !live.record.planId || live.record.planId === planId;
	});
}

function findLatestMatchingRun(
	member: ResearchSwarmMemberSnapshot,
	runs: readonly RunRecord[],
	planId: string,
	planWorkspaceId?: string,
): RunRecord | undefined {
	const matchesMember = (run: RunRecord) =>
		matchesMemberRunTarget(member, run.to) && matchesPlanScope(run, planId, planWorkspaceId);
	if (member.dispatchToken) {
		return runs.find((run) => run.dispatchToken === member.dispatchToken && matchesMember(run));
	}
	if (member.childSessionId) {
		return runs.find((run) => run.sessionId === member.childSessionId && matchesMember(run));
	}
	const memberSpawnedMs = Date.parse(member.spawnedAt);
	const memberUpdatedMs = Date.parse(member.updatedAt);
	const floorMs = Number.isFinite(memberUpdatedMs) ? memberUpdatedMs : memberSpawnedMs;
	return runs.find((run) => {
		if (!matchesMember(run)) return false;
		if (!Number.isFinite(floorMs)) return true;
		const startedMs = Date.parse(run.startedAt);
		return Number.isFinite(startedMs) && startedMs >= floorMs;
	});
}

function applyReconciledMemberTx(
	tx: PlanDbTx,
	planId: string,
	current: ResearchSwarmMemberSnapshot,
	matched: RunRecord,
	nextStatus: ResearchSwarmMemberStatus,
	nowIso: string,
): void {
	const sessionTaint = mergeSessionTaint(current, matched);
	tx.putMember(planId, {
		...current,
		status: nextStatus,
		childSessionId: current.childSessionId ?? matched.sessionId,
		...(sessionTaint ? { tainted: true, taintSources: sessionTaint.taintSources } : {}),
		updatedAt: nowIso,
		stoppedAt: matched.finishedAt ?? nowIso,
	});
	const isolated = isMemberScopeIsolatedTx(
		tx,
		planId,
		current.memberId,
		current.currentTicketId,
		current.presetBotId,
	);
	if (nextStatus === "failed" || nextStatus === "stopped") {
		releaseEphemeralMemberTicketsTx(tx, {
			planId,
			memberId: current.memberId,
			...(current.currentTicketId ? { scopeTicketId: current.currentTicketId } : {}),
			status: nextStatus,
			...(!isolated && matched.summary ? { failNote: matched.summary } : {}),
			now: nowIso,
		});
		return;
	}
	if (nextStatus === "done" && !isolated && !current.autoSettleBlocked && current.currentTicketId) {
		settleEphemeralTicketDoneTx(tx, {
			planId,
			memberId: current.memberId,
			...(current.presetBotId ? { presetBotId: current.presetBotId } : {}),
			ticketId: current.currentTicketId,
			summary: matched.summary,
			...(sessionTaint ? { sessionTaint } : {}),
			now: nowIso,
		});
	}
}

/**
 * Reconciles `swarm_members` still marked `working` when `runs.json` already records a terminal
 * status for their latest matching run (fallback for async/timeout or crash gaps).
 */
export function reconcileStaleWorkingMembers(db: PlanDb, planId: string, agentDir?: string): string[] {
	const pendingFinishes = getRuntimeState().pendingMemberFinishes;
	const working = db
		.listMembers(planId)
		.filter(
			(member) =>
				member.status === "working" &&
				!pendingFinishes.has(`${planId}/${member.memberId}`) &&
				!hasLiveRunningDispatch(member, planId),
		);
	if (working.length === 0) return [];
	const runs = listRunRecords(undefined, agentDir);
	if (runs.length === 0) return [];
	const planWorkspaceId = workspaceId(db.getPlan(planId)?.projectDir);
	const reconciled: string[] = [];
	const nowIso = new Date().toISOString();
	db.transaction((tx) => {
		for (const snapshot of working) {
			const matched = findLatestMatchingRun(snapshot, runs, planId, planWorkspaceId);
			if (!matched) continue;
			const nextStatus = terminalStatusFromRun(matched);
			if (!nextStatus) continue;
			const current = tx.getMember(planId, snapshot.memberId);
			if (current?.status !== "working") continue;
			if (!matchesMemberRunTarget(current, matched.to)) continue;
			if (current.childSessionId && matched.sessionId !== current.childSessionId) continue;
			if (current.dispatchToken && matched.dispatchToken !== current.dispatchToken) continue;
			applyReconciledMemberTx(tx, planId, current, matched, nextStatus, nowIso);
			reconciled.push(current.memberId);
		}
		if (reconciled.length > 0) reconcilePlanTerminalStateTx(tx, planId, nowIso);
	});
	return reconciled;
}
