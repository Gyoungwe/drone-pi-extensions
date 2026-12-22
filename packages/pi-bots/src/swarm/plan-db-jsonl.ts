import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { withFileLockSync } from "@gyoungwe/node-runtime/file-lock";
import { writeJsonAtomicSync } from "@gyoungwe/node-runtime/fs-atomic";
import { canonicalizePathSync, isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import {
	createJsonlSwarmBoardOps,
	type JsonlBoardSnapshotPart,
	type SwarmBoardTxOps,
} from "./swarm-board-db.js";
import type { ResearchPlan, ResearchTicket } from "./ticket-schema.js";

export type DeliveryStatus = "pending" | "delivered";
export type OperationStatus = "in_flight" | "completed";

export interface OperationRecord {
	readonly operationId: string;
	readonly planId: string;
	readonly ticketId: string;
	readonly planHash: string;
	readonly status: OperationStatus;
	readonly shiftGeneration: number;
	readonly attemptId?: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly completedAt?: string;
}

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

export interface PlanDbTx extends SwarmBoardTxOps {
	getPlan(planId: string): ResearchPlan | undefined;
	listPlans(): ResearchPlan[];
	putPlan(plan: ResearchPlan): void;
	getTicket(planId: string, ticketId: string): ResearchTicket | undefined;
	listTickets(planId: string): ResearchTicket[];
	putTicket(ticket: ResearchTicket): void;
	getDelivery(planId: string, ticketId: string, deliveryKey: string): DeliveryRecord | undefined;
	listDeliveries(planId: string): DeliveryRecord[];
	putDelivery(record: DeliveryRecord): void;
	getOperation(planId: string, operationId: string): OperationRecord | undefined;
	listOperations(planId: string): OperationRecord[];
	putOperation(record: OperationRecord): void;
}

interface JsonlLedgerSnapshot extends JsonlBoardSnapshotPart {
	version: 1;
	plans: Record<string, ResearchPlan>;
	tickets: Record<string, ResearchTicket>;
	deliveries: Record<string, DeliveryRecord>;
	operations?: Record<string, OperationRecord>;
}

const ticketCompositeKey = (planId: string, ticketId: string): string => `${planId}\u0000${ticketId}`;
const deliveryCompositeKey = (planId: string, ticketId: string, deliveryKey: string): string =>
	`${planId}\u0000${ticketId}\u0000${deliveryKey}`;
const operationCompositeKey = (planId: string, operationId: string): string =>
	`${planId}\u0000${operationId}`;

function emptySnapshot(): JsonlLedgerSnapshot {
	return { version: 1, plans: {}, tickets: {}, deliveries: {}, operations: {} };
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
		operations: rec.operations && typeof rec.operations === "object" ? { ...rec.operations } : {},
		...(rec.members && typeof rec.members === "object" ? { members: { ...rec.members } } : {}),
		...(rec.boardPosts && typeof rec.boardPosts === "object" ? { boardPosts: { ...rec.boardPosts } } : {}),
		...(rec.budgetShares && typeof rec.budgetShares === "object" && !Array.isArray(rec.budgetShares)
			? { budgetShares: { ...rec.budgetShares } }
			: {}),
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
		getOperation(planId, operationId) {
			const record = snapshot.operations?.[operationCompositeKey(planId, operationId)];
			return record ? structuredClone(record) : undefined;
		},
		listOperations(planId) {
			return Object.values(snapshot.operations ?? {})
				.filter((record) => record.planId === planId)
				.map((record) => structuredClone(record))
				.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.operationId.localeCompare(b.operationId));
		},
		putOperation(record) {
			if (!snapshot.operations) snapshot.operations = {};
			snapshot.operations[operationCompositeKey(record.planId, record.operationId)] = structuredClone(record);
			dirty = true;
		},
		...createJsonlSwarmBoardOps(snapshot, () => {
			dirty = true;
		}),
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
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isSafeSwarmId(swarmId: string): boolean {
	if (!SAFE_SWARM_ID_RE.test(swarmId)) return false;
	if (swarmId === "." || swarmId === ".." || swarmId.endsWith(".")) return false;
	return !WINDOWS_RESERVED_NAME_RE.test(swarmId);
}

function assertSafeDirSegment(
	dirPath: string,
	trustedRoot: string,
	label: string,
	strictChild = false,
): void {
	try {
		const info = lstatSync(dirPath);
		if (info.isSymbolicLink()) throw new Error(`Refusing symlink in ${label}: ${dirPath}`);
		if (!info.isDirectory()) throw new Error(`${label} must be a directory: ${dirPath}`);
		const real = realpathSync(dirPath);
		if (!isPathWithin(real, trustedRoot) || (strictChild && real === trustedRoot)) {
			throw new Error(`${label} escapes project root`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
}

/** Read-only audit export to `<projectDir>/.drone-runs/<swarmId>/ledger.jsonl` (never used as scheduling truth). */
export function exportPlanLedgerJsonl(projectDir: string, swarmId: string, entry: LedgerAuditEntry): string {
	if (!isSafeSwarmId(swarmId)) throw new Error(`Invalid swarmId for audit ledger export: ${swarmId}`);
	const trustedRoot = realpathSync(resolve(projectDir));
	const runsRoot = join(trustedRoot, ".drone-runs");
	assertSafeDirSegment(runsRoot, trustedRoot, ".drone-runs", true);
	mkdirSync(runsRoot, { recursive: true });
	assertSafeDirSegment(runsRoot, trustedRoot, ".drone-runs", true);
	const realRunsRoot = realpathSync(runsRoot);
	const swarmDir = join(realRunsRoot, swarmId);
	assertSafeDirSegment(swarmDir, realRunsRoot, "swarm audit directory", true);
	mkdirSync(swarmDir, { recursive: true });
	assertSafeDirSegment(swarmDir, realRunsRoot, "swarm audit directory", true);
	const realSwarmDir = realpathSync(swarmDir);
	const ledgerPath = join(realSwarmDir, "ledger.jsonl");
	try {
		const info = lstatSync(ledgerPath);
		if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) {
			throw new Error("Refusing unsafe audit ledger path");
		}
		if (!isPathWithin(realpathSync(ledgerPath), realSwarmDir)) {
			throw new Error("Audit ledger escapes project root");
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
	let fd: number;
	try {
		fd = openSync(ledgerPath, flags, 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP") {
			throw new Error("Refusing unsafe audit ledger path", { cause: error });
		}
		throw error;
	}
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile() || opened.nlink > 1) throw new Error("Refusing unsafe audit ledger path");
		const record = { ...entry, exportedAt: entry.exportedAt ?? new Date().toISOString() };
		writeSync(fd, `${JSON.stringify(record)}\n`, undefined, "utf8");
	} finally {
		closeSync(fd);
	}
	return ledgerPath;
}

const SYNCED_PATH_PATTERNS = [
	/(?:^|[/\\])mobile documents(?:[/\\]|$)/i,
	/(?:^|[/\\])com~apple~clouddocs(?:[/\\]|$)/i,
	/(?:^|[/\\])icloud(?:\s+drive)?(?:[/\\]|$)/i,
	/(?:^|[/\\])dropbox(?:[/\\]|$)/i,
	/(?:^|[/\\])onedrive(?:\s*-[^/\\]*)?(?:[/\\]|$)/i,
	/(?:^|[/\\])google\s*drive(?:[/\\]|$)/i,
	/(?:^|[/\\])cloudstorage(?:[/\\]|$)/i,
	/(?:^|[/\\])box\s*sync(?:[/\\]|$)/i,
	/(?:^|[/\\])(?:nextcloud|owncloud|pcloud)(?:[/\\]|$)/i,
	/^(?:\\\\|\/\/)[^/\\]+[/\\][^/\\]+/,
];

export function isSyncedOrNetworkPath(dirPath: string): boolean {
	const raw = dirPath.trim();
	if (!raw) return false;
	const resolved = resolve(raw);
	let canonical = resolved;
	try {
		canonical = canonicalizePathSync(resolved);
	} catch {
		// Fall back to lexical resolution if path cannot be canonicalized.
	}
	return SYNCED_PATH_PATTERNS.some(
		(pattern) => pattern.test(raw) || pattern.test(resolved) || pattern.test(canonical),
	);
}
