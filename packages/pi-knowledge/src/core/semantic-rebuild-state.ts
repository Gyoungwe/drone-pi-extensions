import type { DatabaseSync } from "node:sqlite";

export type SemanticRebuildLifecycle = "idle" | "pending" | "rebuilding" | "ready" | "error";

export interface SemanticActiveConfigRecord {
	readonly fingerprint: string;
	readonly provider: string;
	readonly model: string;
	readonly dimension: number;
	readonly updatedAt: string;
}

export interface SemanticRebuildStateRecord {
	readonly state: SemanticRebuildLifecycle;
	readonly targetFingerprint: string;
	readonly previousFingerprint: string | null;
	readonly provider: string;
	readonly model: string;
	readonly dimension: number;
	readonly updatedAt: string;
	readonly error?: string;
}

const ACTIVE_KEY = "active_config";
const REBUILD_KEY = "rebuild_state";

/** Ensures the additive `semantic_state` metadata table exists (zero breaking schema migration). */
export function ensureSemanticStateTable(db: DatabaseSync): void {
	db.exec("CREATE TABLE IF NOT EXISTS semantic_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);");
}

function readJsonState<T>(db: DatabaseSync, key: string): T | null {
	ensureSemanticStateTable(db);
	const row = db.prepare("SELECT value FROM semantic_state WHERE key=?").get(key) as
		| { value?: string }
		| undefined;
	if (!row?.value) return null;
	try {
		return JSON.parse(row.value) as T;
	} catch {
		return null;
	}
}

function writeJsonState(db: DatabaseSync, key: string, value: unknown): void {
	ensureSemanticStateTable(db);
	db.prepare(
		"INSERT INTO semantic_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
	).run(key, JSON.stringify(value));
}

export function readActiveSemanticConfig(db: DatabaseSync): SemanticActiveConfigRecord | null {
	return readJsonState<SemanticActiveConfigRecord>(db, ACTIVE_KEY);
}

export function readSemanticRebuildState(db: DatabaseSync): SemanticRebuildStateRecord | null {
	return readJsonState<SemanticRebuildStateRecord>(db, REBUILD_KEY);
}

/**
 * Detects provider/model/dimension fingerprint changes and persists a durable `"pending"` rebuild
 * state in SQLite metadata without deleting existing vectors or dropping writes.
 */
export function syncSemanticRebuildState(
	db: DatabaseSync,
	input: {
		readonly fingerprint: string;
		readonly provider: string;
		readonly model: string;
		readonly dimension: number;
	},
): SemanticRebuildStateRecord {
	const now = new Date().toISOString();
	const active = readActiveSemanticConfig(db);
	const existing = readSemanticRebuildState(db);

	if (!active) {
		const initial: SemanticRebuildStateRecord =
			existing && existing.targetFingerprint === input.fingerprint
				? existing
				: {
						state: "pending",
						targetFingerprint: input.fingerprint,
						previousFingerprint: null,
						provider: input.provider,
						model: input.model,
						dimension: input.dimension,
						updatedAt: now,
					};
		writeJsonState(db, REBUILD_KEY, initial);
		return initial;
	}

	if (active.fingerprint === input.fingerprint && active.dimension === input.dimension) {
		if (existing && existing.targetFingerprint === input.fingerprint && existing.state === "error") {
			return existing;
		}
		const ready: SemanticRebuildStateRecord = {
			state: "ready",
			targetFingerprint: input.fingerprint,
			previousFingerprint: existing?.previousFingerprint ?? null,
			provider: input.provider,
			model: input.model,
			dimension: input.dimension,
			updatedAt: now,
		};
		writeJsonState(db, REBUILD_KEY, ready);
		return ready;
	}

	// Fingerprint or dimension switched: preserve old vectors and persist pending rebuild across restarts.
	const switched: SemanticRebuildStateRecord = {
		state:
			existing && existing.targetFingerprint === input.fingerprint && existing.state === "rebuilding"
				? "rebuilding"
				: "pending",
		targetFingerprint: input.fingerprint,
		previousFingerprint: active.fingerprint,
		provider: input.provider,
		model: input.model,
		dimension: input.dimension,
		updatedAt: now,
	};
	writeJsonState(db, REBUILD_KEY, switched);
	return switched;
}

/** Updates durable rebuild lifecycle state (e.g. `rebuilding`, `ready`, or `error` on download/load failure). */
export function markSemanticRebuildState(
	db: DatabaseSync,
	input: {
		readonly state: SemanticRebuildLifecycle;
		readonly fingerprint: string;
		readonly provider: string;
		readonly model: string;
		readonly dimension: number;
		readonly error?: string;
	},
): SemanticRebuildStateRecord {
	const now = new Date().toISOString();
	const active = readActiveSemanticConfig(db);
	const existing = readSemanticRebuildState(db);
	const previousFingerprint =
		existing?.targetFingerprint === input.fingerprint
			? existing.previousFingerprint
			: active && active.fingerprint !== input.fingerprint
				? active.fingerprint
				: null;
	const record: SemanticRebuildStateRecord = {
		state: input.state,
		targetFingerprint: input.fingerprint,
		previousFingerprint,
		provider: input.provider,
		model: input.model,
		dimension: input.dimension,
		updatedAt: now,
		...(input.error ? { error: input.error } : {}),
	};
	writeJsonState(db, REBUILD_KEY, record);
	if (input.state === "ready") {
		writeJsonState(db, ACTIVE_KEY, {
			fingerprint: input.fingerprint,
			provider: input.provider,
			model: input.model,
			dimension: input.dimension,
			updatedAt: now,
		} satisfies SemanticActiveConfigRecord);
	}
	return record;
}

/** Handles worker `semanticState` RPC operations (`read` | `sync` | `mark`). */
export function handleSemanticStateOp(
	db: DatabaseSync,
	args: Record<string, unknown>,
): { active: SemanticActiveConfigRecord | null; rebuild: SemanticRebuildStateRecord | null } {
	const action = typeof args.action === "string" ? args.action : "read";
	const fingerprint = typeof args.fingerprint === "string" ? args.fingerprint : "";
	const provider = typeof args.provider === "string" ? args.provider : "";
	const model = typeof args.model === "string" ? args.model : "";
	const dimension =
		typeof args.dimension === "number" && Number.isInteger(args.dimension) ? args.dimension : 0;
	if (action === "sync" && fingerprint) {
		const rebuild = syncSemanticRebuildState(db, { fingerprint, provider, model, dimension });
		return { active: readActiveSemanticConfig(db), rebuild };
	}
	if (action === "mark" && fingerprint) {
		const state =
			args.state === "idle" ||
			args.state === "pending" ||
			args.state === "rebuilding" ||
			args.state === "ready" ||
			args.state === "error"
				? args.state
				: "rebuilding";
		const error = typeof args.error === "string" ? args.error : undefined;
		const rebuild = markSemanticRebuildState(db, {
			state,
			fingerprint,
			provider,
			model,
			dimension,
			error,
		});
		return { active: readActiveSemanticConfig(db), rebuild };
	}
	return { active: readActiveSemanticConfig(db), rebuild: readSemanticRebuildState(db) };
}
