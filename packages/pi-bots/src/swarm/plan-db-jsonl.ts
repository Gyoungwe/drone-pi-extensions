import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { withFileLockSync } from "@gyoungwe/node-runtime/file-lock";
import { writeJsonAtomicSync } from "@gyoungwe/node-runtime/fs-atomic";
import { isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import type { ResearchPlan, ResearchTicket } from "./ticket-schema.js";

export type DeliveryStatus = "pending" | "delivered";

export interface DeliveryRecord {
	readonly planId: string;
	readonly ticketId: string;
	readonly deliveryKey: string;
	readonly status: DeliveryStatus;
	readonly attemptCount: number;
	readonly payloadDigest: string;
	readonly createdAt: string;
	readonly deliveredAt?: string;
}

export interface PlanDbTx {
	getPlan(planId: string): ResearchPlan | undefined;
	listPlans(): ResearchPlan[];
	putPlan(plan: ResearchPlan): void;
	getTicket(planId: string, ticketId: string): ResearchTicket | undefined;
	listTickets(planId: string): ResearchTicket[];
	putTicket(ticket: ResearchTicket): void;
	getDelivery(planId: string, ticketId: string, deliveryKey: string): DeliveryRecord | undefined;
	listDeliveries(planId: string): DeliveryRecord[];
	putDelivery(record: DeliveryRecord): void;
}

interface JsonlLedgerSnapshot {
	version: 1;
	plans: Record<string, ResearchPlan>;
	tickets: Record<string, ResearchTicket>;
	deliveries: Record<string, DeliveryRecord>;
}

const ticketCompositeKey = (planId: string, ticketId: string): string => `${planId}\u0000${ticketId}`;
const deliveryCompositeKey = (planId: string, ticketId: string, deliveryKey: string): string =>
	`${planId}\u0000${ticketId}\u0000${deliveryKey}`;

function emptySnapshot(): JsonlLedgerSnapshot {
	return { version: 1, plans: {}, tickets: {}, deliveries: {} };
}

function readSnapshot(filePath: string): JsonlLedgerSnapshot {
	if (!existsSync(filePath)) return emptySnapshot();
	const raw = readFileSync(filePath, "utf8").trim();
	if (!raw) return emptySnapshot();
	const parsed: unknown = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object") {
		throw new Error(`Corrupted plan ledger snapshot: ${filePath}`);
	}
	const rec = parsed as Partial<JsonlLedgerSnapshot>;
	return {
		version: 1,
		plans: rec.plans && typeof rec.plans === "object" ? { ...rec.plans } : {},
		tickets: rec.tickets && typeof rec.tickets === "object" ? { ...rec.tickets } : {},
		deliveries: rec.deliveries && typeof rec.deliveries === "object" ? { ...rec.deliveries } : {},
	};
}

function createTxOverSnapshot(snapshot: JsonlLedgerSnapshot): { tx: PlanDbTx; isDirty: () => boolean } {
	let dirty = false;
	const tx: PlanDbTx = {
		getPlan(planId) {
			const plan = snapshot.plans[planId];
			return plan ? structuredClone(plan) : undefined;
		},
		listPlans() {
			return Object.values(snapshot.plans)
				.map((plan) => structuredClone(plan))
				.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.planId.localeCompare(b.planId));
		},
		putPlan(plan) {
			snapshot.plans[plan.planId] = structuredClone(plan);
			dirty = true;
		},
		getTicket(planId, ticketId) {
			const ticket = snapshot.tickets[ticketCompositeKey(planId, ticketId)];
			return ticket ? structuredClone(ticket) : undefined;
		},
		listTickets(planId) {
			return Object.values(snapshot.tickets)
				.filter((ticket) => ticket.planId === planId)
				.map((ticket) => structuredClone(ticket))
				.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.ticketId.localeCompare(b.ticketId));
		},
		putTicket(ticket) {
			snapshot.tickets[ticketCompositeKey(ticket.planId, ticket.ticketId)] = structuredClone(ticket);
			dirty = true;
		},
		getDelivery(planId, ticketId, deliveryKey) {
			const record = snapshot.deliveries[deliveryCompositeKey(planId, ticketId, deliveryKey)];
			return record ? structuredClone(record) : undefined;
		},
		listDeliveries(planId) {
			return Object.values(snapshot.deliveries)
				.filter((record) => record.planId === planId)
				.map((record) => structuredClone(record))
				.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.deliveryKey.localeCompare(b.deliveryKey));
		},
		putDelivery(record) {
			snapshot.deliveries[deliveryCompositeKey(record.planId, record.ticketId, record.deliveryKey)] =
				structuredClone(record);
			dirty = true;
		},
	};
	return { tx, isDirty: () => dirty };
}

export interface RawLedgerDriver {
	readonly backend: "sqlite" | "jsonl";
	readonly storagePath: string;
	transaction<T>(fn: (tx: PlanDbTx) => T): T;
	read<T>(fn: (tx: PlanDbTx) => T): T;
	close(): void;
}

export function createJsonlLedgerDriver(dataDir: string): RawLedgerDriver {
	mkdirSync(dataDir, { recursive: true });
	const storagePath = join(dataDir, "plans-ledger.json");
	const lockPath = `${storagePath}.lock`;
	let closed = false;

	const assertOpen = () => {
		if (closed) throw new Error("PlanDb is closed");
	};

	return {
		backend: "jsonl",
		storagePath,
		transaction<T>(fn: (tx: PlanDbTx) => T): T {
			assertOpen();
			return withFileLockSync(lockPath, () => {
				const snapshot = readSnapshot(storagePath);
				const { tx, isDirty } = createTxOverSnapshot(snapshot);
				const result = fn(tx);
				if (isDirty()) {
					mkdirSync(dirname(storagePath), { recursive: true });
					writeJsonAtomicSync(storagePath, snapshot, { mkdir: true });
				}
				return result;
			});
		},
		read<T>(fn: (tx: PlanDbTx) => T): T {
			assertOpen();
			return withFileLockSync(lockPath, () => {
				const snapshot = readSnapshot(storagePath);
				const { tx } = createTxOverSnapshot(snapshot);
				return fn(tx);
			});
		},
		close(): void {
			closed = true;
		},
	};
}

export interface LedgerAuditEntry {
	readonly event: string;
	readonly planId: string;
	readonly ticketId?: string;
	readonly status?: string;
	readonly detail?: Record<string, unknown>;
	readonly exportedAt?: string;
}

const SAFE_SWARM_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function assertSafeDirSegment(dirPath: string, trustedRoot: string, label: string): void {
	try {
		const info = lstatSync(dirPath);
		if (info.isSymbolicLink()) throw new Error(`Refusing symlink in ${label}: ${dirPath}`);
		if (!info.isDirectory()) throw new Error(`${label} must be a directory: ${dirPath}`);
		if (!isPathWithin(realpathSync(dirPath), trustedRoot)) throw new Error(`${label} escapes project root`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
}

/** Read-only audit export to `<projectDir>/.drone-runs/<swarmId>/ledger.jsonl` (never used as scheduling truth). */
export function exportPlanLedgerJsonl(projectDir: string, swarmId: string, entry: LedgerAuditEntry): string {
	if (!SAFE_SWARM_ID_RE.test(swarmId)) throw new Error(`Invalid swarmId for audit ledger export: ${swarmId}`);
	const trustedRoot = realpathSync(resolve(projectDir));
	const runsRoot = join(trustedRoot, ".drone-runs");
	assertSafeDirSegment(runsRoot, trustedRoot, ".drone-runs");
	mkdirSync(runsRoot, { recursive: true });
	assertSafeDirSegment(runsRoot, trustedRoot, ".drone-runs");
	const swarmDir = join(runsRoot, swarmId);
	assertSafeDirSegment(swarmDir, trustedRoot, "swarm audit directory");
	mkdirSync(swarmDir, { recursive: true });
	assertSafeDirSegment(swarmDir, trustedRoot, "swarm audit directory");
	const ledgerPath = join(swarmDir, "ledger.jsonl");
	try {
		const info = lstatSync(ledgerPath);
		if (info.isSymbolicLink() || !info.isFile()) throw new Error("Refusing unsafe audit ledger path");
		if (!isPathWithin(realpathSync(ledgerPath), trustedRoot))
			throw new Error("Audit ledger escapes project root");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const record = { ...entry, exportedAt: entry.exportedAt ?? new Date().toISOString() };
	appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, "utf8");
	return ledgerPath;
}
