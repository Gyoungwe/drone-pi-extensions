import type { DatabaseSync } from "node:sqlite";
import type {
	BuiltEphemeralBot,
	EphemeralMemberSync,
	EphemeralOutcomeLike,
} from "../tools/subagent-ephemeral.js";
import { releaseEphemeralMemberTicketsTx } from "./ephemeral-recovery.js";
import { runMemberFinish, supersedeMemberFinish } from "./member-finish-retry.js";
import { openPlanDb } from "./plan-db.js";
import type { OperationRecord, OperationStatus, PlanDbTx } from "./plan-db-jsonl.js";
import {
	findActiveBlindTicketsFor,
	isTerminalMemberStatus,
	isTicketUnrevealedBlind,
	type ListSwarmBoardPostsOptions,
	MAX_BOARD_POST_TEXT_CHARS,
	type NewSwarmBoardPostInput,
	type ResearchSwarmBoardPostRecord,
	type ResearchSwarmMemberSnapshot,
	type ResearchSwarmMemberStatus,
	sanitizeSwarmField,
} from "./swarm-board-schema.js";
import type { ResearchTicket } from "./ticket-schema.js";

export type StoredJsonlMemberRecord = ResearchSwarmMemberSnapshot & { readonly planId: string };

export interface JsonlBoardSnapshotPart {
	members?: Record<string, StoredJsonlMemberRecord>;
	boardPosts?: Record<string, ResearchSwarmBoardPostRecord>;
}

export interface SwarmBoardTxOps {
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

const memberKey = (planId: string, memberId: string): string => `${planId}:${memberId}`;
const boardPostKey = (planId: string, seq: number): string => `${planId}:${seq}`;

function stripPlanIdFromMember(record: StoredJsonlMemberRecord): ResearchSwarmMemberSnapshot {
	const { planId: _planId, ...member } = structuredClone(record);
	return member;
}

export function createSqliteSwarmBoardOps(db: DatabaseSync): SwarmBoardTxOps {
	return {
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

function statusFromEphemeralOutcome(outcome: EphemeralOutcomeLike): ResearchSwarmMemberStatus {
	if (outcome.status === "completed") return "done";
	if (outcome.status === "aborted") return "stopped";
	if (outcome.status === "failed") return "failed";
	return outcome.state === "needs_input" ? "waiting" : "working";
}

/** Fail closed: a member that is the assignee of an unrevealed blind ticket is always scoped (and isolated) to it. */
function resolveEphemeralScope(
	db: {
		getTicket(planId: string, id: string): ResearchTicket | undefined;
		listTickets(planId: string): ResearchTicket[];
	},
	planId: string,
	built: BuiltEphemeralBot,
): { ticketId?: string; isolated: boolean } {
	const active = findActiveBlindTicketsFor(db.listTickets(planId), built.bot.id);
	const ticketId = built.ticketId || active[0]?.ticketId;
	const linked = built.ticketId ? db.getTicket(planId, built.ticketId) : undefined;
	// An unresolved explicit ticketId may be a case/whitespace variant of a blind ticket.
	const isolated =
		active.length > 0 || (Boolean(built.ticketId) && (!linked || isTicketUnrevealedBlind(linked)));
	return { ...(ticketId ? { ticketId } : {}), isolated };
}

function syncEphemeralStart(built: BuiltEphemeralBot, agentDir?: string): void {
	const planId = built.planId;
	if (!planId) return;
	const db = openPlanDb({ agentDir });
	try {
		if (!db.getPlan(planId)) return;
		const nowIso = new Date().toISOString();
		const existing = db.getMember(planId, built.bot.id);
		const scope = resolveEphemeralScope(db, planId, built);
		db.putMember(planId, {
			memberId: built.bot.id,
			displayName: built.bot.name,
			roleSummary: built.roleSummary,
			brief: built.brief,
			ephemeral: true,
			status: "working",
			capabilities: built.capabilities,
			...(built.bot.model ? { model: built.bot.model } : {}),
			...(scope.ticketId ? { currentTicketId: scope.ticketId } : {}),
			spawnedAt: existing?.spawnedAt ?? nowIso,
			updatedAt: nowIso,
		});
	} finally {
		db.close();
	}
}

function syncEphemeralSessionBound(built: BuiltEphemeralBot, sessionId: string, agentDir?: string): void {
	const planId = built.planId;
	if (!planId || !sessionId) return;
	const db = openPlanDb({ agentDir });
	try {
		db.transaction((tx) => {
			if (!tx.getPlan(planId)) return;
			const existing = tx.getMember(planId, built.bot.id);
			if (existing?.status !== "working" || existing.childSessionId === sessionId) return;
			tx.putMember(planId, { ...existing, childSessionId: sessionId, updatedAt: new Date().toISOString() });
		});
	} finally {
		db.close();
	}
}

function shouldSkipEphemeralFinish(
	existing: ResearchSwarmMemberSnapshot | undefined,
	outcome: EphemeralOutcomeLike,
): boolean {
	if (!existing) return false;
	if (isTerminalMemberStatus(existing.status)) return true;
	return Boolean(
		existing.childSessionId && outcome.sessionId && existing.childSessionId !== outcome.sessionId,
	);
}

function syncEphemeralFinish(
	built: BuiltEphemeralBot,
	outcome: EphemeralOutcomeLike,
	agentDir?: string,
): void {
	const planId = built.planId;
	if (!planId) return;
	const db = openPlanDb({ agentDir });
	try {
		const nowIso = new Date().toISOString();
		const nextStatus = statusFromEphemeralOutcome(outcome);
		const terminal = isTerminalMemberStatus(nextStatus);
		db.transaction((tx) => {
			if (!tx.getPlan(planId)) return;
			const existing = tx.getMember(planId, built.bot.id);
			if (shouldSkipEphemeralFinish(existing, outcome)) return;
			const { ticketId, isolated } = resolveEphemeralScope(tx, planId, built);
			const summaryText = isolated
				? `@${built.bot.id} finished blind review step (${nextStatus}).`
				: `@${built.bot.id} ${nextStatus}: ${outcome.text || "completed"}`;
			tx.putMember(planId, {
				memberId: built.bot.id,
				displayName: built.bot.name,
				roleSummary: existing?.roleSummary ?? built.roleSummary,
				brief: existing?.brief ?? built.brief,
				ephemeral: true,
				status: nextStatus,
				capabilities: existing?.capabilities ?? built.capabilities,
				...(built.bot.model ? { model: built.bot.model } : {}),
				...(ticketId ? { currentTicketId: ticketId } : {}),
				...(outcome.sessionId ? { childSessionId: outcome.sessionId } : {}),
				spawnedAt: existing?.spawnedAt ?? nowIso,
				updatedAt: nowIso,
				...(terminal ? { stoppedAt: nowIso } : {}),
			});
			if (nextStatus === "failed" || nextStatus === "stopped") {
				releaseEphemeralMemberTicketsTx(tx, {
					planId,
					memberId: built.bot.id,
					...(ticketId ? { scopeTicketId: ticketId } : {}),
					status: nextStatus,
					...(!isolated && outcome.text ? { failNote: outcome.text } : {}),
					now: nowIso,
				});
			}
			tx.appendBoardPost(planId, {
				planId,
				authorId: built.bot.id,
				authorName: built.bot.name,
				targetIds: ["coordinator"],
				kind: terminal ? "handoff" : "progress",
				...(ticketId ? { ticketId } : {}),
				text: sanitizeSwarmField(summaryText, MAX_BOARD_POST_TEXT_CHARS, false),
				...(isolated ? { isolated: true } : {}),
				createdAt: nowIso,
			});
		});
	} finally {
		db.close();
	}
}

export function createEphemeralMemberSync(agentDir?: string): EphemeralMemberSync {
	return {
		onStart: (built) => {
			supersedeMemberFinish(`${built.planId}/${built.bot.id}`);
			syncEphemeralStart(built, agentDir);
		},
		onSessionBound: (built, sessionId) => syncEphemeralSessionBound(built, sessionId, agentDir),
		onFinish: (built, outcome) =>
			runMemberFinish(`${built.planId}/${built.bot.id}`, () => syncEphemeralFinish(built, outcome, agentDir)),
	};
}
