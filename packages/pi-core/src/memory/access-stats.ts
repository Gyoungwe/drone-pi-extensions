/**
 * Lightweight local access-frequency ledger backed by Node built-in `node:sqlite` (`DatabaseSync`).
 * Zero external npm dependencies and zero `sqlite-vec`.
 * Batch-updates recalled memory hit counts inside a single `BEGIN IMMEDIATE ... COMMIT` transaction
 * to avoid N separate fsync calls, and degrades gracefully on DB errors without blocking recall.
 */

import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const ACCESS_STATS_DB_FILE = ".memory-access-stats.sqlite";

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS memory_access_stats (
	entry_key TEXT PRIMARY KEY,
	namespace TEXT NOT NULL,
	access_count INTEGER NOT NULL,
	last_accessed_at TEXT NOT NULL
)`;

const UPSERT_HIT_SQL = `
INSERT INTO memory_access_stats (entry_key, namespace, access_count, last_accessed_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(entry_key) DO UPDATE SET
	namespace = excluded.namespace,
	access_count = memory_access_stats.access_count + excluded.access_count,
	last_accessed_at = CASE
		WHEN excluded.last_accessed_at > memory_access_stats.last_accessed_at
		THEN excluded.last_accessed_at
		ELSE memory_access_stats.last_accessed_at
	END`;

const QUERY_CHUNK_SIZE = 400;

export interface MemoryAccessStat {
	readonly entryKey: string;
	readonly namespace: string;
	readonly accessCount: number;
	readonly lastAccessedAt: string;
}

export interface AccessHitInput {
	readonly entryKey: string;
	readonly namespace: string;
	readonly accessedAt?: string;
}

export interface BatchAccessResult {
	readonly ok: boolean;
	readonly updated: number;
	readonly error?: string;
}

export function defaultAccessStatsDbPath(memoryDir: string): string {
	return join(memoryDir, ACCESS_STATS_DB_FILE);
}

/** Build a stable entry key combining layer/namespace and memory filename. */
export function memoryAccessEntryKey(namespace: string, file: string): string {
	return `${namespace}:${file}`;
}

function assertSafeSqlitePath(dbPath: string): void {
	if (dbPath === ":memory:") return;
	const parentDir = resolve(dirname(dbPath));
	if (lstatSync(parentDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(`Refusing symlinked sqlite directory: ${parentDir}`);
	}
	for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
		if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new Error(`Refusing symlinked sqlite file: ${candidate}`);
		}
	}
}

function openStatsDatabase(dbPath: string): DatabaseSync {
	assertSafeSqlitePath(dbPath);
	if (dbPath !== ":memory:") {
		mkdirSync(dirname(dbPath), { recursive: true });
	}
	const db = new DatabaseSync(dbPath);
	try {
		db.exec("PRAGMA busy_timeout = 3000;");
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec(CREATE_TABLE_SQL);
		return db;
	} catch (error) {
		try {
			db.close();
		} catch {
			// Ignore close error after failed initialization.
		}
		throw error;
	}
}

function aggregateHits(
	hits: readonly AccessHitInput[],
	fallbackNow: string,
): Map<string, { namespace: string; delta: number; lastAccessedAt: string }> {
	const grouped = new Map<string, { namespace: string; delta: number; lastAccessedAt: string }>();
	for (const hit of hits) {
		const entryKey = hit.entryKey?.trim();
		const namespace = hit.namespace?.trim();
		if (!entryKey || !namespace) continue;
		const ts = hit.accessedAt?.trim() || fallbackNow;
		const existing = grouped.get(entryKey);
		if (!existing) {
			grouped.set(entryKey, { namespace, delta: 1, lastAccessedAt: ts });
		} else {
			existing.delta += 1;
			existing.namespace = namespace;
			if (ts > existing.lastAccessedAt) existing.lastAccessedAt = ts;
		}
	}
	return grouped;
}

/**
 * Batch-upsert access counts and `last_accessed_at` for recalled memories inside a single SQLite
 * `BEGIN IMMEDIATE ... COMMIT` transaction. Never throws on DB failure; returns `{ ok: false }`.
 */
export function recordAccessHits(
	dbPath: string,
	hits: readonly AccessHitInput[],
	options: { readonly now?: string } = {},
): BatchAccessResult {
	const fallbackNow = options.now?.trim() || new Date().toISOString();
	const grouped = aggregateHits(hits, fallbackNow);
	if (grouped.size === 0) return { ok: true, updated: 0 };

	let db: DatabaseSync | undefined;
	try {
		db = openStatsDatabase(dbPath);
		const stmt = db.prepare(UPSERT_HIT_SQL);
		db.exec("BEGIN IMMEDIATE;");
		try {
			for (const [entryKey, item] of grouped) {
				stmt.run(entryKey, item.namespace, item.delta, item.lastAccessedAt);
			}
			db.exec("COMMIT;");
		} catch (txError) {
			try {
				db.exec("ROLLBACK;");
			} catch {
				// Ignore rollback failure after aborted transaction.
			}
			throw txError;
		}
		return { ok: true, updated: grouped.size };
	} catch (error) {
		return {
			ok: false,
			updated: 0,
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close error during graceful degradation.
		}
	}
}

interface RawStatRow {
	readonly entry_key?: unknown;
	readonly namespace?: unknown;
	readonly access_count?: unknown;
	readonly last_accessed_at?: unknown;
}

/**
 * Fetch access stats for `keys` as a map (`entryKey -> MemoryAccessStat`).
 * Gracefully returns an empty map when the DB does not exist or cannot be read.
 */
export function getAccessStatsMap(dbPath: string, keys: readonly string[]): Map<string, MemoryAccessStat> {
	const result = new Map<string, MemoryAccessStat>();
	const uniqueKeys = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
	if (uniqueKeys.length === 0) return result;
	if (dbPath !== ":memory:" && !existsSync(dbPath)) return result;

	let db: DatabaseSync | undefined;
	try {
		db = openStatsDatabase(dbPath);
		for (let offset = 0; offset < uniqueKeys.length; offset += QUERY_CHUNK_SIZE) {
			const chunk = uniqueKeys.slice(offset, offset + QUERY_CHUNK_SIZE);
			const placeholders = chunk.map(() => "?").join(", ");
			const sql = `SELECT entry_key, namespace, access_count, last_accessed_at FROM memory_access_stats WHERE entry_key IN (${placeholders})`;
			const rows = db.prepare(sql).all(...chunk) as RawStatRow[];
			for (const row of rows) {
				if (
					typeof row.entry_key === "string" &&
					typeof row.namespace === "string" &&
					typeof row.access_count === "number" &&
					typeof row.last_accessed_at === "string"
				) {
					result.set(row.entry_key, {
						entryKey: row.entry_key,
						namespace: row.namespace,
						accessCount: row.access_count,
						lastAccessedAt: row.last_accessed_at,
					});
				}
			}
		}
	} catch {
		// Graceful degradation: never block sleep hygiene or recall on SQLite read errors.
		return new Map();
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close error.
		}
	}
	return result;
}
