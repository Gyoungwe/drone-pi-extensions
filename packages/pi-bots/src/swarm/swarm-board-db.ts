import type { DatabaseSync } from "node:sqlite";
import {
	BUDGET_SHARE_SCHEMA_SQL,
	type BudgetShareTxOps,
	createJsonlBudgetShareOps,
	createSqliteBudgetShareOps,
	type JsonlBudgetSharesPart,
} from "./budget-shares.js";
import type { OperationRecord, OperationStatus, PlanDbTx } from "./plan-db-jsonl.js";
import type {
	ListSwarmBoardPostsOptions,
	NewSwarmBoardPostInput,
	ResearchSwarmBoardPostRecord,
	ResearchSwarmMemberSnapshot,
} from "./swarm-board-schema.js";

export { createEphemeralMemberSync } from "./ephemeral-member-sync.js";

export type StoredJsonlMemberRecord = ResearchSwarmMemberSnapshot & { readonly planId: string };

export interface JsonlBoardSnapshotPart extends JsonlBudgetSharesPart {
	members?: Record<string, StoredJsonlMemberRecord>;
	boardPosts?: Record<string, ResearchSwarmBoardPostRecord>;
}

export interface SwarmBoardTxOps extends BudgetShareTxOps {
	putMember(planId: string, member: ResearchSwarmMemberSnapshot): void;
	getMember(planId: string, memberId: string): ResearchSwarmMemberSnapshot | undefined;
	listMembers(planId: string): ResearchSwarmMemberSnapshot[];
	appendBoardPost(planId: string, post: NewSwarmBoardPostInput): ResearchSwarmBoardPostRecord;
	listBoardPosts(planId: string, options?: ListSwarmBoardPostsOptions): ResearchSwarmBoardPostRecord[];
}

export const SWARM_BOARD_SCHEMA_SQL = [
	`CREATE TABLE IF NOT EXISTS swarm_members (
		plan_id TEXT NOT NULL, member_id TEXT NOT NULL, status TEXT NOT NULL, ephemeral INTEGER NOT NULL,
		payload_json TEXT NOT NULL, spawned_at TEXT NOT NULL, updated_at TEXT NOT NULL,
		PRIMARY KEY (plan_id, member_id), FOREIGN KEY (plan_id) REFERENCES plans(plan_id) ON DELETE CASCADE
	);`,
	`CREATE TABLE IF NOT EXISTS swarm_board_posts (
		plan_id TEXT NOT NULL, seq INTEGER NOT NULL, author_id TEXT NOT NULL, kind TEXT NOT NULL,
		ticket_id TEXT, isolated INTEGER NOT NULL DEFAULT 0, payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
		PRIMARY KEY (plan_id, seq), FOREIGN KEY (plan_id) REFERENCES plans(plan_id) ON DELETE CASCADE
	);`,
	BUDGET_SHARE_SCHEMA_SQL,
].join("\n");

const UPSERT_OPERATION_SQL = `INSERT INTO operations (plan_id, operation_id, ticket_id, plan_hash, status, shift_generation, attempt_id, created_at, updated_at, completed_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(plan_id, operation_id) DO UPDATE SET
status=excluded.status, shift_generation=excluded.shift_generation, attempt_id=excluded.attempt_id, updated_at=excluded.updated_at, completed_at=excluded.completed_at`;

function rowToOperation(r: Record<string, unknown>): OperationRecord {
	return {
		operationId: String(r.operation_id),
		planId: String(r.plan_id),
		ticketId: String(r.ticket_id),
		planHash: String(r.plan_hash),
		status: r.status as OperationStatus,
		shiftGeneration: Number(r.shift_generation),
		...(typeof r.attempt_id === "string" ? { attemptId: r.attempt_id } : {}),
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at),
		...(typeof r.completed_at === "string" ? { completedAt: r.completed_at } : {}),
	};
}

export function createSqliteOperationOps(
	db: DatabaseSync,
): Pick<PlanDbTx, "getOperation" | "listOperations" | "putOperation"> {
	return {
		getOperation(planId, operationId) {
			const row = db
				.prepare("SELECT * FROM operations WHERE plan_id = ? AND operation_id = ?")
				.get(planId, operationId) as Record<string, unknown> | undefined;
			return row ? rowToOperation(row) : undefined;
		},
		listOperations(planId) {
			const rows = db
				.prepare("SELECT * FROM operations WHERE plan_id = ? ORDER BY created_at ASC, operation_id ASC")
				.all(planId) as Record<string, unknown>[];
			return rows.map(rowToOperation);
		},
		putOperation(o) {
			db.prepare(UPSERT_OPERATION_SQL).run(
				o.planId,
				o.operationId,
				o.ticketId,
				o.planHash,
				o.status,
				o.shiftGeneration,
				o.attemptId ?? null,
				o.createdAt,
				o.updatedAt,
				o.completedAt ?? null,
			);
		},
	};
}

const UPSERT_MEMBER_SQL = `INSERT INTO swarm_members (plan_id, member_id, status, ephemeral, payload_json, spawned_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(plan_id, member_id) DO UPDATE SET
status=excluded.status, ephemeral=excluded.ephemeral, payload_json=excluded.payload_json, updated_at=excluded.updated_at`;

const INSERT_BOARD_POST_SQL = `INSERT INTO swarm_board_posts (plan_id, seq, author_id, kind, ticket_id, isolated, payload_json, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

const memberKey = (planId: string, memberId: string): string => `${planId}\u0000${memberId}`;
const boardPostKey = (planId: string, seq: number): string => `${planId}:${seq}`;

function stripPlanIdFromMember(record: StoredJsonlMemberRecord): ResearchSwarmMemberSnapshot {
	const { planId: _planId, ...member } = structuredClone(record);
	return member;
}

export function createSqliteSwarmBoardOps(db: DatabaseSync): SwarmBoardTxOps {
	return {
		...createSqliteBudgetShareOps(db),
		putMember(planId, member) {
			db.prepare(UPSERT_MEMBER_SQL).run(
				planId,
				member.memberId,
				member.status,
				member.ephemeral ? 1 : 0,
				JSON.stringify(member),
				member.spawnedAt,
				member.updatedAt,
			);
		},
		getMember(planId, memberId) {
			const row = db
				.prepare("SELECT payload_json FROM swarm_members WHERE plan_id = ? AND member_id = ?")
				.get(planId, memberId) as { payload_json?: string } | undefined;
			return row?.payload_json ? (JSON.parse(row.payload_json) as ResearchSwarmMemberSnapshot) : undefined;
		},
		listMembers(planId) {
			const rows = db
				.prepare(
					"SELECT payload_json FROM swarm_members WHERE plan_id = ? ORDER BY spawned_at ASC, member_id ASC",
				)
				.all(planId) as { payload_json: string }[];
			return rows.map((row) => JSON.parse(row.payload_json) as ResearchSwarmMemberSnapshot);
		},
		appendBoardPost(planId, post) {
			if (!db.isTransaction) throw new Error("Board sequence allocation requires a write transaction.");
			const maxRow = db
				.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM swarm_board_posts WHERE plan_id = ?")
				.get(planId) as { max_seq?: number } | undefined;
			const seq = Number(maxRow?.max_seq ?? 0) + 1;
			const record: ResearchSwarmBoardPostRecord = { ...post, planId, seq };
			db.prepare(INSERT_BOARD_POST_SQL).run(
				planId,
				seq,
				record.authorId,
				record.kind,
				record.ticketId ?? null,
				record.isolated ? 1 : 0,
				JSON.stringify(record),
				record.createdAt,
			);
			return record;
		},
		listBoardPosts(planId, options) {
			const clauses = ["plan_id = ?"];
			const args: (string | number)[] = [planId];
			if (options?.sinceSeq !== undefined && Number.isFinite(options.sinceSeq)) {
				clauses.push("seq > ?");
				args.push(Math.floor(options.sinceSeq));
			}
			if (options?.includeIsolated !== true) {
				clauses.push("isolated = 0");
			}
			let sql = `SELECT payload_json FROM swarm_board_posts WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`;
			if (options?.limit !== undefined && Number.isFinite(options.limit)) {
				sql += " LIMIT ?";
				args.push(Math.max(0, Math.floor(options.limit)));
			}
			const rows = db.prepare(sql).all(...args) as { payload_json: string }[];
			return rows.map((row) => JSON.parse(row.payload_json) as ResearchSwarmBoardPostRecord);
		},
	};
}

export function createJsonlSwarmBoardOps(
	snapshot: JsonlBoardSnapshotPart,
	markDirty: () => void,
): SwarmBoardTxOps {
	return {
		...createJsonlBudgetShareOps(snapshot, markDirty),
		putMember(planId, member) {
			if (!snapshot.members) snapshot.members = {};
			snapshot.members[memberKey(planId, member.memberId)] = { ...structuredClone(member), planId };
			markDirty();
		},
		getMember(planId, memberId) {
			const rec = snapshot.members?.[memberKey(planId, memberId)];
			return rec ? stripPlanIdFromMember(rec) : undefined;
		},
		listMembers(planId) {
			return Object.values(snapshot.members ?? {})
				.filter((rec) => rec.planId === planId)
				.map(stripPlanIdFromMember)
				.sort((a, b) => a.spawnedAt.localeCompare(b.spawnedAt) || a.memberId.localeCompare(b.memberId));
		},
		appendBoardPost(planId, post) {
			if (!snapshot.boardPosts) snapshot.boardPosts = {};
			let maxSeq = 0;
			for (const existing of Object.values(snapshot.boardPosts)) {
				if (existing.planId === planId && existing.seq > maxSeq) maxSeq = existing.seq;
			}
			const seq = maxSeq + 1;
			const record: ResearchSwarmBoardPostRecord = { ...structuredClone(post), planId, seq };
			snapshot.boardPosts[boardPostKey(planId, seq)] = record;
			markDirty();
			return structuredClone(record);
		},
		listBoardPosts(planId, options) {
			const sinceSeq =
				options?.sinceSeq !== undefined && Number.isFinite(options.sinceSeq)
					? Math.floor(options.sinceSeq)
					: undefined;
			const includeIsolated = options?.includeIsolated === true;
			const filtered = Object.values(snapshot.boardPosts ?? {})
				.filter((rec) => {
					if (rec.planId !== planId) return false;
					if (sinceSeq !== undefined && rec.seq <= sinceSeq) return false;
					if (!includeIsolated && rec.isolated === true) return false;
					return true;
				})
				.map((rec) => structuredClone(rec))
				.sort((a, b) => a.seq - b.seq);
			if (options?.limit !== undefined && Number.isFinite(options.limit)) {
				return filtered.slice(0, Math.max(0, Math.floor(options.limit)));
			}
			return filtered;
		},
	};
}
