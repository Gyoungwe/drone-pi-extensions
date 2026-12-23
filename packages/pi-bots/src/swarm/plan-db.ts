import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Check } from "@gyoungwe/node-runtime/schema";
import { getPiBotsPaths } from "../paths.js";
import {
	createJsonlLedgerDriver,
	type DeliveryRecord,
	type DeliveryStatus,
	exportPlanLedgerJsonl,
	isSyncedOrNetworkPath,
	type LedgerAuditEntry,
	type OperationRecord,
	type OperationStatus,
	type PlanDbTx,
	type RawLedgerDriver,
} from "./plan-db-jsonl.js";
import {
	createSqliteOperationOps,
	createSqliteSwarmBoardOps,
	SWARM_BOARD_SCHEMA_SQL,
} from "./swarm-board-db.js";
import type {
	ListSwarmBoardPostsOptions,
	NewSwarmBoardPostInput,
	ResearchSwarmBoardPostRecord,
	ResearchSwarmMemberSnapshot,
} from "./swarm-board-schema.js";
import {
	type ResearchPlan,
	ResearchPlanSchema,
	type ResearchTicket,
	ResearchTicketSchema,
	validateTicketDag,
} from "./ticket-schema.js";

export type { DeliveryRecord, DeliveryStatus, LedgerAuditEntry, OperationRecord, OperationStatus, PlanDbTx };
export { exportPlanLedgerJsonl, isSyncedOrNetworkPath };
export type PlanDbBackendKind = "sqlite" | "jsonl";

export interface SqliteProbeResult {
	readonly ok: boolean;
	readonly reason?: string;
}

export interface PlanDbOptions {
	readonly agentDir?: string;
	readonly dataDir?: string;
	readonly backend?: "auto" | PlanDbBackendKind;
	readonly sqliteProbe?: (dirPath: string) => SqliteProbeResult;
}

const verifiedWalDirKeys = new Set<string>();

function resolveWalDirCacheKey(dirPath: string): string | null {
	if (isSyncedOrNetworkPath(dirPath)) return null;
	const st = lstatSync(dirPath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
	return `${st.dev}:${st.ino}`;
}

export function probeSqliteWalSupport(dirPath: string): SqliteProbeResult {
	if (isSyncedOrNetworkPath(dirPath)) return { ok: false, reason: "synced_or_network_path" };
	mkdirSync(dirPath, { recursive: true });
	const probePath = join(dirPath, `.plans-wal-probe-${process.pid}-${Date.now()}.sqlite`);
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(probePath);
		db.exec("PRAGMA busy_timeout = 5000");
		const row = db.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode?: string } | undefined;
		const mode = String(row?.journal_mode ?? "").toLowerCase();
		return mode === "wal" ? { ok: true } : { ok: false, reason: `wal_unavailable:${mode || "unknown"}` };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	} finally {
		db?.close();
		for (const suffix of ["", "-wal", "-shm"]) {
			try {
				rmSync(`${probePath}${suffix}`, { force: true, maxRetries: 3, retryDelay: 20 });
			} catch {
				/* best-effort cleanup */
			}
		}
	}
}

/** WAL support is a property of the directory's filesystem, so one successful probe per dev:ino suffices. */
function probeSqliteWalSupportCached(dirPath: string): SqliteProbeResult {
	const key = resolveWalDirCacheKey(dirPath);
	if (key && verifiedWalDirKeys.has(key)) return { ok: true };
	const probe = probeSqliteWalSupport(dirPath);
	const verifiedKey = probe.ok ? resolveWalDirCacheKey(dirPath) : null;
	if (verifiedKey) verifiedWalDirKeys.add(verifiedKey);
	return probe;
}

const SCHEMA_SQL = [
	`CREATE TABLE IF NOT EXISTS plans (
		plan_id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, title TEXT NOT NULL, plan_hash TEXT NOT NULL,
		status TEXT NOT NULL, root_budget_limit REAL NOT NULL, root_budget_used REAL NOT NULL,
		root_budget_reserved REAL NOT NULL DEFAULT 0, project_dir TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
	);`,
	`CREATE TABLE IF NOT EXISTS tickets (
		plan_id TEXT NOT NULL, ticket_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
		rework_round INTEGER NOT NULL, max_rework_rounds INTEGER NOT NULL, blind_visibility TEXT NOT NULL,
		tainted INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
		PRIMARY KEY (plan_id, ticket_id), FOREIGN KEY (plan_id) REFERENCES plans(plan_id) ON DELETE CASCADE
	);`,
	`CREATE TABLE IF NOT EXISTS deliveries (
		plan_id TEXT NOT NULL, ticket_id TEXT NOT NULL, delivery_key TEXT NOT NULL, status TEXT NOT NULL,
		attempt_count INTEGER NOT NULL, payload_digest TEXT NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT,
		PRIMARY KEY (plan_id, ticket_id, delivery_key), FOREIGN KEY (plan_id) REFERENCES plans(plan_id) ON DELETE CASCADE
	);`,
	`CREATE TABLE IF NOT EXISTS operations (
		plan_id TEXT NOT NULL, operation_id TEXT NOT NULL, ticket_id TEXT NOT NULL, plan_hash TEXT NOT NULL,
		status TEXT NOT NULL, shift_generation INTEGER NOT NULL, attempt_id TEXT,
		created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT,
		PRIMARY KEY (plan_id, operation_id), FOREIGN KEY (plan_id) REFERENCES plans(plan_id) ON DELETE CASCADE
	);`,
].join("\n");

const UPSERT_PLAN_SQL = `INSERT INTO plans (plan_id, swarm_id, title, plan_hash, status, root_budget_limit, root_budget_used, root_budget_reserved, project_dir, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(plan_id) DO UPDATE SET
swarm_id=excluded.swarm_id, title=excluded.title, plan_hash=excluded.plan_hash, status=excluded.status,
root_budget_limit=excluded.root_budget_limit, root_budget_used=excluded.root_budget_used,
root_budget_reserved=excluded.root_budget_reserved, project_dir=COALESCE(excluded.project_dir, plans.project_dir), updated_at=excluded.updated_at`;

const UPSERT_TICKET_SQL = `INSERT INTO tickets (plan_id, ticket_id, kind, status, rework_round, max_rework_rounds, blind_visibility, tainted, payload_json, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(plan_id, ticket_id) DO UPDATE SET
kind=excluded.kind, status=excluded.status, rework_round=excluded.rework_round, max_rework_rounds=excluded.max_rework_rounds,
blind_visibility=excluded.blind_visibility, tainted=excluded.tainted, payload_json=excluded.payload_json, updated_at=excluded.updated_at`;

const UPSERT_DELIVERY_SQL = `INSERT INTO deliveries (plan_id, ticket_id, delivery_key, status, attempt_count, payload_digest, created_at, delivered_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(plan_id, ticket_id, delivery_key) DO UPDATE SET
status=excluded.status, attempt_count=excluded.attempt_count, payload_digest=excluded.payload_digest, delivered_at=excluded.delivered_at`;

function rowToPlan(row: Record<string, unknown>): ResearchPlan {
	return {
		planId: String(row.plan_id),
		swarmId: String(row.swarm_id),
		title: String(row.title),
		planHash: String(row.plan_hash),
		status: row.status as ResearchPlan["status"],
		rootBudgetLimit: Number(row.root_budget_limit),
		rootBudgetUsed: Number(row.root_budget_used),
		rootBudgetReserved: Number(row.root_budget_reserved ?? 0),
		...(typeof row.project_dir === "string" && row.project_dir.trim()
			? { projectDir: row.project_dir.trim() }
			: {}),
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

function rowToDelivery(row: Record<string, unknown>): DeliveryRecord {
	return {
		planId: String(row.plan_id),
		ticketId: String(row.ticket_id),
		deliveryKey: String(row.delivery_key),
		status: row.status as DeliveryStatus,
		attemptCount: Number(row.attempt_count),
		payloadDigest: String(row.payload_digest),
		createdAt: String(row.created_at),
		...(typeof row.delivered_at === "string" ? { deliveredAt: row.delivered_at } : {}),
	};
}

function createPlanOps(db: DatabaseSync): Pick<PlanDbTx, "getPlan" | "listPlans" | "putPlan"> {
	return {
		getPlan(planId) {
			const row = db.prepare("SELECT * FROM plans WHERE plan_id = ?").get(planId) as
				| Record<string, unknown>
				| undefined;
			return row ? rowToPlan(row) : undefined;
		},
		listPlans() {
			const rows = db.prepare("SELECT * FROM plans ORDER BY created_at ASC, plan_id ASC").all() as Record<
				string,
				unknown
			>[];
			return rows.map(rowToPlan);
		},
		putPlan(p) {
			db.prepare(UPSERT_PLAN_SQL).run(
				p.planId,
				p.swarmId,
				p.title,
				p.planHash,
				p.status,
				p.rootBudgetLimit,
				p.rootBudgetUsed,
				p.rootBudgetReserved ?? 0,
				p.projectDir ?? null,
				p.createdAt,
				p.updatedAt,
			);
		},
	};
}

function createTicketOps(db: DatabaseSync): Pick<PlanDbTx, "getTicket" | "listTickets" | "putTicket"> {
	return {
		getTicket(planId, ticketId) {
			const row = db
				.prepare("SELECT payload_json FROM tickets WHERE plan_id = ? AND ticket_id = ?")
				.get(planId, ticketId) as { payload_json?: string } | undefined;
			return row?.payload_json ? (JSON.parse(row.payload_json) as ResearchTicket) : undefined;
		},
		listTickets(planId) {
			const rows = db
				.prepare("SELECT payload_json FROM tickets WHERE plan_id = ? ORDER BY created_at ASC, ticket_id ASC")
				.all(planId) as { payload_json: string }[];
			return rows.map((row) => JSON.parse(row.payload_json) as ResearchTicket);
		},
		putTicket(t) {
			db.prepare(UPSERT_TICKET_SQL).run(
				t.planId,
				t.ticketId,
				t.kind,
				t.status,
				t.reworkRound,
				t.maxReworkRounds,
				t.blindVisibility,
				t.tainted ? 1 : 0,
				JSON.stringify(t),
				t.createdAt,
				t.updatedAt,
			);
		},
	};
}

function createDeliveryOps(
	db: DatabaseSync,
): Pick<PlanDbTx, "getDelivery" | "listDeliveries" | "putDelivery"> {
	return {
		getDelivery(planId, ticketId, deliveryKey) {
			const row = db
				.prepare("SELECT * FROM deliveries WHERE plan_id = ? AND ticket_id = ? AND delivery_key = ?")
				.get(planId, ticketId, deliveryKey) as Record<string, unknown> | undefined;
			return row ? rowToDelivery(row) : undefined;
		},
		listDeliveries(planId) {
			const rows = db
				.prepare("SELECT * FROM deliveries WHERE plan_id = ? ORDER BY created_at ASC, delivery_key ASC")
				.all(planId) as Record<string, unknown>[];
			return rows.map(rowToDelivery);
		},
		putDelivery(r) {
			db.prepare(UPSERT_DELIVERY_SQL).run(
				r.planId,
				r.ticketId,
				r.deliveryKey,
				r.status,
				r.attemptCount,
				r.payloadDigest,
				r.createdAt,
				r.deliveredAt ?? null,
			);
		},
	};
}

const createSqliteTx = (db: DatabaseSync): PlanDbTx => ({
	...createPlanOps(db),
	...createTicketOps(db),
	...createDeliveryOps(db),
	...createSqliteOperationOps(db),
	...createSqliteSwarmBoardOps(db),
});

function createSqliteLedgerDriver(dataDir: string): RawLedgerDriver {
	mkdirSync(dataDir, { recursive: true });
	const storagePath = join(dataDir, "plans.sqlite");
	const db = new DatabaseSync(storagePath);
	db.exec(
		"PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
	);
	db.exec(SCHEMA_SQL);
	const cols = db.prepare("PRAGMA table_info(plans)").all() as { name?: string }[];
	if (!cols.some((c) => c.name === "project_dir")) db.exec("ALTER TABLE plans ADD COLUMN project_dir TEXT;");
	if (!cols.some((c) => c.name === "root_budget_reserved"))
		db.exec("ALTER TABLE plans ADD COLUMN root_budget_reserved REAL NOT NULL DEFAULT 0;");
	db.exec("CREATE INDEX IF NOT EXISTS idx_plans_project_dir ON plans(project_dir);");
	db.exec(SWARM_BOARD_SCHEMA_SQL);
	const tx = createSqliteTx(db);
	let closed = false;
	const assertOpen = () => {
		if (closed) throw new Error("PlanDb is closed");
	};
	return {
		backend: "sqlite",
		storagePath,
		transaction<T>(fn: (tx: PlanDbTx) => T): T {
			assertOpen();
			db.exec("BEGIN IMMEDIATE");
			try {
				const result = fn(tx);
				db.exec("COMMIT");
				return result;
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {
					// Ignore rollback failure when SQLite already aborted the transaction.
				}
				throw error;
			}
		},
		read<T>(fn: (tx: PlanDbTx) => T): T {
			assertOpen();
			return fn(tx);
		},
		close(): void {
			if (closed) return;
			closed = true;
			db.close();
		},
	};
}

export class PlanDb {
	readonly backend: PlanDbBackendKind;
	readonly storagePath: string;
	readonly fallbackReason?: string;
	readonly #driver: RawLedgerDriver;

	constructor(options: PlanDbOptions = {}) {
		const dataDir = options.dataDir ?? getPiBotsPaths(options.agentDir).dataDir;
		const requested = options.backend ?? "auto";
		if (requested === "jsonl") {
			this.#driver = createJsonlLedgerDriver(dataDir);
		} else {
			const probe = (options.sqliteProbe ?? probeSqliteWalSupportCached)(dataDir);
			if (probe.ok) {
				this.#driver = createSqliteLedgerDriver(dataDir);
			} else if (requested === "sqlite") {
				throw new Error(`SQLite WAL unavailable for ${dataDir}: ${probe.reason ?? "unknown"}`);
			} else {
				this.fallbackReason = probe.reason ?? "sqlite_unavailable";
				this.#driver = createJsonlLedgerDriver(dataDir);
			}
		}
		this.backend = this.#driver.backend;
		this.storagePath = this.#driver.storagePath;
	}

	transaction = <T>(fn: (tx: PlanDbTx) => T): T => this.#driver.transaction(fn);
	getPlan = (planId: string): ResearchPlan | undefined => this.#driver.read((tx) => tx.getPlan(planId));
	listPlans = (): ResearchPlan[] => this.#driver.read((tx) => tx.listPlans());
	getTicket = (planId: string, ticketId: string): ResearchTicket | undefined =>
		this.#driver.read((tx) => tx.getTicket(planId, ticketId));
	listTickets = (planId: string): ResearchTicket[] => this.#driver.read((tx) => tx.listTickets(planId));
	getDeliveryRecord = (planId: string, ticketId: string, deliveryKey: string): DeliveryRecord | undefined =>
		this.#driver.read((tx) => tx.getDelivery(planId, ticketId, deliveryKey));
	listDeliveries = (planId: string): DeliveryRecord[] => this.#driver.read((tx) => tx.listDeliveries(planId));
	getOperation = (planId: string, operationId: string): OperationRecord | undefined =>
		this.#driver.read((tx) => tx.getOperation(planId, operationId));
	listOperations = (planId: string): OperationRecord[] =>
		this.#driver.read((tx) => tx.listOperations(planId));
	putMember = (planId: string, member: ResearchSwarmMemberSnapshot): void =>
		this.#driver.transaction((tx) => tx.putMember(planId, member));
	getMember = (planId: string, memberId: string): ResearchSwarmMemberSnapshot | undefined =>
		this.#driver.read((tx) => tx.getMember(planId, memberId));
	listMembers = (planId: string): ResearchSwarmMemberSnapshot[] =>
		this.#driver.read((tx) => tx.listMembers(planId));
	appendBoardPost = (planId: string, post: NewSwarmBoardPostInput): ResearchSwarmBoardPostRecord =>
		this.#driver.transaction((tx) => tx.appendBoardPost(planId, post));
	listBoardPosts = (planId: string, options?: ListSwarmBoardPostsOptions): ResearchSwarmBoardPostRecord[] =>
		this.#driver.read((tx) => tx.listBoardPosts(planId, options));
	close = (): void => this.#driver.close();

	createPlan(plan: ResearchPlan, tickets: readonly ResearchTicket[]): void {
		const { planId } = plan;
		if (!Check(ResearchPlanSchema, plan)) throw new Error(`Invalid ResearchPlan: ${planId}`);
		for (const ticket of tickets) {
			const { ticketId } = ticket;
			if (!Check(ResearchTicketSchema, ticket)) throw new Error(`Invalid ResearchTicket: ${ticketId}`);
			if (ticket.planId !== plan.planId) throw new Error(`Ticket ${ticket.ticketId} planId mismatch`);
		}
		const dag = validateTicketDag(tickets);
		if (!dag.ok) throw new Error(dag.error ?? "Invalid ticket DAG");
		this.#driver.transaction((tx) => {
			if (tx.getPlan(plan.planId)) throw new Error(`Plan already exists: ${plan.planId}`);
			tx.putPlan(plan);
			for (const ticket of tickets) tx.putTicket(ticket);
		});
	}

	upsertTicket(ticket: ResearchTicket): void {
		const { ticketId } = ticket;
		if (!Check(ResearchTicketSchema, ticket)) throw new Error(`Invalid ResearchTicket: ${ticketId}`);
		this.#driver.transaction((tx) => {
			if (!tx.getPlan(ticket.planId)) throw new Error(`Plan not found: ${ticket.planId}`);
			tx.putTicket(ticket);
		});
	}
}

export const openPlanDb = (options: PlanDbOptions = {}): PlanDb => new PlanDb(options);
