import type { DatabaseSync } from "node:sqlite";
import { assembleProjectedBoard, mergeMemberRow, mergeTicketRow } from "./store-projection-rows.js";
import {
	buildPlanFilter,
	collectPlanIsolation,
	type GroupedPlansOverview,
	groupOverviewItems,
	type IsolatedBlindSessionsResult,
	type ListPlanBoardProjectionsOptions,
	matchesPlanRow,
	type PlanBoardListResult,
	type PlanBoardProjectionResult,
	type PlanOverviewItem,
	type PlanProjectGroup,
	type ProjectedPlanBoard,
	type ProjectedPlanStatus,
	type ProjectedTicketSnapshot,
	type ReadGroupedPlansOptions,
	type ReadIsolatedBlindSessionsOptions,
	type ReadPlanBoardOptions,
	toOverviewItem,
} from "./store-projection-types.js";
import {
	asRec,
	asStr,
	extractRecordList,
	groupByPlanId,
	inspectPlanStoreSafety,
	isOptionalLedgerCollection,
	MAX_PLAN_LEDGER_BYTES,
	openReadOnlyPlanSqlite,
	type Rec,
	readJsonBoundedSync,
} from "./store-readonly-io.js";

export type {
	GroupedPlansOverview,
	IsolatedBlindSessionsResult,
	ListPlanBoardProjectionsOptions,
	PlanBoardListResult,
	PlanBoardProjectionResult,
	PlanOverviewItem,
	PlanProjectGroup,
	ProjectedPlanBoard,
	ProjectedPlanStatus,
	ProjectedTicketSnapshot,
	ReadGroupedPlansOptions,
	ReadIsolatedBlindSessionsOptions,
	ReadPlanBoardOptions,
};

function sqliteHasTable(db: DatabaseSync, tableName: string): boolean {
	return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
}

function readValidatedLedger(
	filePath: string,
	checkPosts = false,
):
	| { readonly ok: false }
	| { readonly ok: true; readonly missing: true }
	| { readonly ok: true; readonly missing: false; readonly parsed: Rec; readonly rawPlans: Rec } {
	const read = readJsonBoundedSync(filePath, MAX_PLAN_LEDGER_BYTES);
	if (!read.ok) return { ok: false };
	if (read.missing) return { ok: true, missing: true };
	const parsed = asRec(read.value);
	const rawPlans = asRec(parsed?.plans);
	if (
		!parsed ||
		!rawPlans ||
		!isOptionalLedgerCollection(parsed.tickets) ||
		!isOptionalLedgerCollection(parsed.members) ||
		(checkPosts && !isOptionalLedgerCollection(parsed.boardPosts))
	) {
		return { ok: false };
	}
	return { ok: true, missing: false, parsed, rawPlans };
}

/**
 * Returns read-only plan summaries grouped by canonicalized `projectDir`.
 * Supports SQLite and JSONL backends without creating files or writing to disk.
 */
export function readGroupedPlansOverview(
	agentDir?: string,
	options?: ReadGroupedPlansOptions,
): GroupedPlansOverview {
	const filter = buildPlanFilter(options);
	if (filter.hasProjectFilter && !filter.targetProject) return { ok: true, groups: [] };
	const safety = inspectPlanStoreSafety(agentDir);
	if (!safety.ok) return { ok: false, groups: [] };
	if (safety.mode === "none") return { ok: true, groups: [] };

	if (safety.mode === "sqlite") {
		let db: DatabaseSync | undefined;
		try {
			db = openReadOnlyPlanSqlite(safety.filePath, safety.hasWal);
			const rows = (
				db.prepare("SELECT * FROM plans ORDER BY updated_at DESC, plan_id ASC").all() as Rec[]
			).filter((r) => matchesPlanRow(r, filter));
			if (rows.length === 0) return { ok: true, groups: [] };
			const tc = new Map(
				(db.prepare("SELECT plan_id, COUNT(*) AS cnt FROM tickets GROUP BY plan_id").all() as Rec[]).map(
					(r) => [asStr(r.plan_id) ?? "", Number(r.cnt ?? 0)],
				),
			);
			const mc = sqliteHasTable(db, "swarm_members")
				? new Map(
						(
							db.prepare("SELECT plan_id, COUNT(*) AS cnt FROM swarm_members GROUP BY plan_id").all() as Rec[]
						).map((r) => [asStr(r.plan_id) ?? "", Number(r.cnt ?? 0)]),
					)
				: new Map<string, number>();
			const items = rows.flatMap((row) => {
				const id = asStr(row.plan_id) ?? "";
				const summary = toOverviewItem(row, tc.get(id) ?? 0, mc.get(id) ?? 0, "sqlite");
				return summary ? [summary] : [];
			});
			return { ok: true, groups: groupOverviewItems(items) };
		} catch {
			return { ok: false, groups: [] };
		} finally {
			db?.close();
		}
	}

	const ledger = readValidatedLedger(safety.filePath);
	if (!ledger.ok) return { ok: false, groups: [] };
	if (ledger.missing) return { ok: true, groups: [] };
	const tc = groupByPlanId(ledger.parsed.tickets);
	const mc = groupByPlanId(ledger.parsed.members);
	const items = Object.values(ledger.rawPlans).flatMap((entry) => {
		const rec = asRec(entry);
		if (!rec || !matchesPlanRow(rec, filter)) return [];
		const id = asStr(rec.planId ?? rec.plan_id) ?? "";
		const memberCount = mc.get(id)?.length ?? extractRecordList(rec.members).length;
		const summary = toOverviewItem(rec, tc.get(id)?.length ?? 0, memberCount, "jsonl");
		return summary ? [summary] : [];
	});
	return { ok: true, groups: groupOverviewItems(items) };
}

/**
 * Lists read-only plan board projections with blind-review redaction across SQLite and JSONL backends.
 */
export function listPlanBoardProjections(
	agentDir?: string,
	options?: ListPlanBoardProjectionsOptions,
): PlanBoardListResult {
	const filter = buildPlanFilter(options);
	if (filter.hasProjectFilter && !filter.targetProject) return { ok: true, plans: [] };
	const safety = inspectPlanStoreSafety(agentDir);
	if (!safety.ok) return { ok: false, plans: [] };
	if (safety.mode === "none") return { ok: true, plans: [] };

	if (safety.mode === "sqlite") {
		let db: DatabaseSync | undefined;
		try {
			db = openReadOnlyPlanSqlite(safety.filePath, safety.hasWal);
			const rows = (
				db.prepare("SELECT * FROM plans ORDER BY created_at ASC, plan_id ASC").all() as Rec[]
			).filter((r) => matchesPlanRow(r, filter));
			if (rows.length === 0) return { ok: true, plans: [] };
			const tStmt = db.prepare(
				"SELECT * FROM tickets WHERE plan_id = ? ORDER BY created_at ASC, ticket_id ASC",
			);
			const mStmt = sqliteHasTable(db, "swarm_members")
				? db.prepare("SELECT * FROM swarm_members WHERE plan_id = ?")
				: null;
			const pStmt = sqliteHasTable(db, "swarm_board_posts")
				? db.prepare("SELECT * FROM swarm_board_posts WHERE plan_id = ? ORDER BY seq ASC")
				: null;
			const plans = rows.flatMap((row) => {
				const planId = asStr(row.plan_id);
				if (!planId) return [];
				const rawT = (tStmt.all(planId) as Rec[]).map(mergeTicketRow);
				const rawM = mStmt ? (mStmt.all(planId) as Rec[]).map(mergeMemberRow) : [];
				const rawP = pStmt ? (pStmt.all(planId) as Rec[]) : [];
				const projected = assembleProjectedBoard(row, rawT, rawM, rawP, "sqlite", options);
				return projected ? [projected] : [];
			});
			return { ok: true, plans };
		} catch {
			return { ok: false, plans: [] };
		} finally {
			db?.close();
		}
	}

	const ledger = readValidatedLedger(safety.filePath, true);
	if (!ledger.ok) return { ok: false, plans: [] };
	if (ledger.missing) return { ok: true, plans: [] };
	const ticketsByPlan = groupByPlanId(ledger.parsed.tickets);
	const membersByPlan = groupByPlanId(ledger.parsed.members);
	const postsByPlan = groupByPlanId(ledger.parsed.boardPosts);
	try {
		const plans = Object.values(ledger.rawPlans)
			.flatMap((entry) => {
				const rec = asRec(entry);
				const planId = asStr(rec?.planId ?? rec?.plan_id);
				if (!rec || !planId || !matchesPlanRow(rec, filter)) return [];
				const rawT = (ticketsByPlan.get(planId) ?? []).map(mergeTicketRow);
				const rawM = (membersByPlan.get(planId) ?? extractRecordList(rec.members)).map(mergeMemberRow);
				const rawP = postsByPlan.get(planId) ?? extractRecordList(rec.boardPosts);
				const projected = assembleProjectedBoard(rec, rawT, rawM, rawP, "jsonl", options);
				return projected ? [projected] : [];
			})
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.planId.localeCompare(b.planId));
		return { ok: true, plans };
	} catch {
		return { ok: false, plans: [] };
	}
}

/**
 * Reads a single plan board projection with blind-review redaction and optional projectDir scope check.
 */
export function readPlanBoardProjection(
	agentDir: string | undefined,
	planId: string,
	options?: ReadPlanBoardOptions,
): PlanBoardProjectionResult {
	const id = planId.trim();
	if (!id) return { ok: true, plan: null };
	const listRes = listPlanBoardProjections(agentDir, {
		planId: id,
		authorizedViewerId: options?.authorizedViewerId,
		maxBoardPosts: options?.maxBoardPosts,
	});
	if (!listRes.ok) return { ok: false, plan: null };
	const plan = listRes.plans[0] ?? null;
	if (!plan || options?.expectedProjectDir === undefined) return { ok: true, plan };
	const filter = buildPlanFilter({ projectDir: options.expectedProjectDir, planId: id });
	const planRow: Rec = { planId: plan.planId, projectDir: plan.projectDir, status: plan.status };
	return matchesPlanRow(planRow, filter)
		? { ok: true, plan }
		: { ok: true, plan: null, projectMismatch: true };
}

function emptyIsolatedResult(ok: boolean): IsolatedBlindSessionsResult {
	return {
		ok,
		sessionIds: new Set(),
		isolatedPlanIds: new Set(),
		isolatedTicketIdsByPlan: new Map(),
		isolatedAssigneeKeysByPlan: new Map(),
	};
}

function recordPlanIsolation(
	planId: string,
	rawT: readonly Rec[],
	rawM: readonly Rec[],
	acc: {
		readonly sessionIds: Set<string>;
		readonly isolatedPlanIds: Set<string>;
		readonly isolatedTicketIdsByPlan: Map<string, ReadonlySet<string>>;
		readonly isolatedAssigneeKeysByPlan: Map<string, ReadonlySet<string>>;
	},
): void {
	const iso = collectPlanIsolation(rawT, rawM);
	if (iso.ticketIds.size === 0 && iso.sessionIds.size === 0) return;
	acc.isolatedPlanIds.add(planId);
	acc.isolatedTicketIdsByPlan.set(planId, iso.ticketIds);
	acc.isolatedAssigneeKeysByPlan.set(planId, iso.assigneeKeys);
	for (const sid of iso.sessionIds) acc.sessionIds.add(sid);
}

function readIsolatedFromSqlite(
	filePath: string,
	hasWal: boolean,
	filter: ReturnType<typeof buildPlanFilter>,
	planIdSet: ReadonlySet<string> | undefined,
): IsolatedBlindSessionsResult {
	const acc = {
		sessionIds: new Set<string>(),
		isolatedPlanIds: new Set<string>(),
		isolatedTicketIdsByPlan: new Map<string, ReadonlySet<string>>(),
		isolatedAssigneeKeysByPlan: new Map<string, ReadonlySet<string>>(),
	};
	let db: DatabaseSync | undefined;
	try {
		db = openReadOnlyPlanSqlite(filePath, hasWal);
		const rows = (db.prepare("SELECT * FROM plans").all() as Rec[]).filter((r) => {
			const pid = asStr(r.plan_id);
			return Boolean(pid && (!planIdSet || planIdSet.has(pid)) && matchesPlanRow(r, filter));
		});
		const tStmt = db.prepare("SELECT * FROM tickets WHERE plan_id = ?");
		const mStmt = sqliteHasTable(db, "swarm_members")
			? db.prepare("SELECT * FROM swarm_members WHERE plan_id = ?")
			: null;
		for (const row of rows) {
			const planId = asStr(row.plan_id);
			if (!planId) continue;
			recordPlanIsolation(
				planId,
				(tStmt.all(planId) as Rec[]).map(mergeTicketRow),
				mStmt ? (mStmt.all(planId) as Rec[]).map(mergeMemberRow) : [],
				acc,
			);
		}
		return { ok: true, storageBackend: "sqlite", ...acc };
	} catch {
		return emptyIsolatedResult(false);
	} finally {
		db?.close();
	}
}

function readIsolatedFromLedger(
	filePath: string,
	filter: ReturnType<typeof buildPlanFilter>,
	planIdSet: ReadonlySet<string> | undefined,
): IsolatedBlindSessionsResult {
	const ledger = readValidatedLedger(filePath);
	if (!ledger.ok) return emptyIsolatedResult(false);
	if (ledger.missing) return emptyIsolatedResult(true);
	const acc = {
		sessionIds: new Set<string>(),
		isolatedPlanIds: new Set<string>(),
		isolatedTicketIdsByPlan: new Map<string, ReadonlySet<string>>(),
		isolatedAssigneeKeysByPlan: new Map<string, ReadonlySet<string>>(),
	};
	const ticketsByPlan = groupByPlanId(ledger.parsed.tickets);
	const membersByPlan = groupByPlanId(ledger.parsed.members);
	try {
		for (const entry of Object.values(ledger.rawPlans)) {
			const rec = asRec(entry);
			const planId = asStr(rec?.planId ?? rec?.plan_id);
			if (!rec || !planId || (planIdSet && !planIdSet.has(planId)) || !matchesPlanRow(rec, filter)) continue;
			recordPlanIsolation(
				planId,
				(ticketsByPlan.get(planId) ?? []).map(mergeTicketRow),
				(membersByPlan.get(planId) ?? extractRecordList(rec.members)).map(mergeMemberRow),
				acc,
			);
		}
		return { ok: true, storageBackend: "jsonl", ...acc };
	} catch {
		return emptyIsolatedResult(false);
	}
}

/**
 * Collects all sessionIds isolated by active, unrevealed blind-review tickets across SQLite or JSONL stores,
 * including compound `bot:ticket` assignees and `presetBotId` member bindings.
 */
export function readIsolatedBlindSessions(
	agentDir?: string,
	options?: ReadIsolatedBlindSessionsOptions,
): IsolatedBlindSessionsResult {
	const filter = buildPlanFilter(
		options?.projectDir !== undefined ? { projectDir: options.projectDir } : undefined,
	);
	if (filter.hasProjectFilter && !filter.targetProject) return emptyIsolatedResult(true);
	const planIdSet = options?.planIds ? new Set(options.planIds) : undefined;
	const safety = inspectPlanStoreSafety(agentDir);
	if (!safety.ok) return emptyIsolatedResult(false);
	if (safety.mode === "none") return emptyIsolatedResult(true);
	return safety.mode === "sqlite"
		? readIsolatedFromSqlite(safety.filePath, safety.hasWal, filter, planIdSet)
		: readIsolatedFromLedger(safety.filePath, filter, planIdSet);
}
