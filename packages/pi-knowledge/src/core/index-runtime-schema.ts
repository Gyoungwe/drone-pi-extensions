import type { DatabaseSync, SQLInputValue, StatementResultingChanges, StatementSync } from "node:sqlite";
import type { KnowledgeScopeMode } from "./index-search-scope.js";
import type { LinkResolverDatabase } from "./link-resolver.js";
import { ensureNoteFilenameColumn } from "./note-filename.js";
import { noteDisplayTitle } from "./note-title.js";
import type { StoredNote } from "./note-write-runtime.js";
import { tokenizeKnowledgeText } from "./search-policy.js";
import type { SemanticNoteRow, SemanticScanDb } from "./semantic-scan.js";
import { type LegacyVectorRow, type MigrationStore, migrateVectorStorageOnOpen } from "./vector-migration.js";

export const PENDING_JOBS_SQL =
	"SELECT * FROM jobs WHERE (scope='shared' OR scope=?) AND (? IS NULL OR kind=?) ORDER BY updated DESC LIMIT ?";

/** A prepared statement whose rows have the shape its SELECT names. */
export interface Rows<Row> {
	get(...params: SQLInputValue[]): Row | undefined;
	/** For queries that always yield a row: aggregates, PRAGMA and the seeded meta revision. */
	one(...params: SQLInputValue[]): Row;
	all(...params: SQLInputValue[]): Row[];
	run(...params: SQLInputValue[]): StatementResultingChanges;
}

/** node:sqlite returns untyped rows; the statement's column list fixes their shape. */
export function rowsOf<Row>(statement: StatementSync): Rows<Row> {
	return {
		get: (...params) => statement.get(...params) as Row | undefined, // row shape fixed by the SELECT
		one: (...params) => statement.get(...params) as Row, // never empty; a missing row throws at the caller as before
		all: (...params) => statement.all(...params) as Row[], // row shape fixed by the SELECT
		run: (...params) => statement.run(...params),
	};
}

/** The link resolver's lookups through typed rows. */
export function linkResolverDatabase(db: DatabaseSync): LinkResolverDatabase {
	return { prepare: (sql) => rowsOf<{ path: string }>(db.prepare(sql)) };
}

/** The semantic scan's queries; it binds only its own strings and numbers. */
export function semanticScanDatabase(db: DatabaseSync): SemanticScanDb {
	return {
		prepare: (sql) => {
			const statement = db.prepare(sql);
			const bind = (params: unknown[]) => params as SQLInputValue[]; // the scan's own strings and numbers
			return {
				all: (...params) => rowsOf<SemanticNoteRow>(statement).all(...bind(params)),
				get: (...params) => rowsOf<{ count: number }>(statement).one(...bind(params)),
			};
		},
	};
}

/** The on-open vector migration reads text vectors through the same typed rows. */
function migrationStore(db: DatabaseSync): MigrationStore {
	return { exec: (sql) => db.exec(sql), prepare: (sql) => rowsOf<LegacyVectorRow>(db.prepare(sql)) };
}

/**
 * Worker requests carry plain JSON args built per op by the service layer. Fields an op reads
 * unconditionally are required (the service always sends them for that op); the rest are checked
 * where they are read.
 */
export type IndexRequestArgs = {
	flushPending?: boolean;
	fingerprint?: string | null;
	/** undefined keeps the 0.2 whole-Vault view where an op supports it; null means shared only. */
	project?: string | null;
	scopeMode?: KnowledgeScopeMode;
	projectAliases?: string[];
	path?: string;
	paths: string[];
	startLine?: number;
	maxChars?: number;
	reviewMaxChars?: number;
	query: string;
	limit?: number;
	wikiOnly?: boolean;
	explainerOnly?: boolean;
	candidates?: unknown;
	chunkChars?: number;
	items?: unknown;
	perSeed?: number;
	view?: string;
	mergeMirrors?: boolean;
	force?: boolean;
	offset?: number;
	/** The health check's category filter; it rejects names outside its catalog. */
	category?: string;
	kind?: string | null;
	key: string;
	revision: number;
	vector?: unknown;
	minSimilarity?: unknown;
	targetPath?: string;
};

/** Caught worker errors are Errors; like the untyped code, a null rejection still throws here. */
export const errorMessage = (error: unknown) => String((error as Error).message);

export type TitleRow = Pick<StoredNote, "id" | "path" | "title" | "body">;
export interface CountRow {
	count: number;
}
export interface ValueRow {
	value: number;
}

/** Creates or upgrades the index schema; throws when the database is newer than this worker. */
export function initializeIndexSchema(db: DatabaseSync) {
	const priorSchemaVersion = Number(
		rowsOf<{ user_version: number }>(db.prepare("PRAGMA user_version")).one().user_version ?? 0,
	);
	if (!Number.isInteger(priorSchemaVersion) || priorSchemaVersion > 1)
		throw new Error("Knowledge database schema is newer than this worker");
	db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1500; PRAGMA synchronous=NORMAL;
	CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
	INSERT OR IGNORE INTO meta VALUES('revision',0);
	CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE,
	 title TEXT NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL, signature TEXT NOT NULL,
	 scope TEXT NOT NULL, kind TEXT NOT NULL, bytes INTEGER NOT NULL, filename TEXT NOT NULL DEFAULT '');
	CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(title, terms, tokenize='unicode61');
	CREATE TABLE IF NOT EXISTS links(source TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY(source,target));
	CREATE INDEX IF NOT EXISTS links_target ON links(target);
	CREATE INDEX IF NOT EXISTS notes_scope ON notes(scope,kind);
	CREATE TABLE IF NOT EXISTS jobs(key TEXT PRIMARY KEY, kind TEXT NOT NULL, path TEXT NOT NULL,
	 scope TEXT NOT NULL, revision INTEGER NOT NULL, updated TEXT NOT NULL);
	CREATE INDEX IF NOT EXISTS jobs_scope_updated ON jobs(scope,updated DESC);
	CREATE INDEX IF NOT EXISTS jobs_scope_kind_updated ON jobs(scope,kind,updated DESC);
	CREATE TABLE IF NOT EXISTS problems(path TEXT PRIMARY KEY, message TEXT NOT NULL);
	CREATE TABLE IF NOT EXISTS semantic_chunks(
	 path TEXT NOT NULL, chunk_index INTEGER NOT NULL, hash TEXT NOT NULL, fingerprint TEXT NOT NULL,
	 mtime TEXT NOT NULL, vector BLOB NOT NULL, dimension INTEGER NOT NULL,
	 start_char INTEGER, end_char INTEGER, norm REAL,
	 PRIMARY KEY(path,chunk_index,hash,fingerprint)
	);
	CREATE INDEX IF NOT EXISTS semantic_chunks_lookup ON semantic_chunks(fingerprint,hash,path);
	CREATE TABLE IF NOT EXISTS semantic_meta(fingerprint TEXT PRIMARY KEY, dimension INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS semantic_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
	`);
	if (priorSchemaVersion < 1) db.exec("PRAGMA user_version=1;");
	// Node titles now prefer an ingestion topic / frontmatter title over a file-name H1.
	// Refresh stored titles once from the indexed bodies; no file is re-read or rewritten.
	if (!db.prepare("SELECT value FROM meta WHERE key='titlePolicy'").get()) {
		db.exec("BEGIN IMMEDIATE");
		try {
			const setTitle = db.prepare("UPDATE notes SET title=? WHERE id=?");
			const setSearchTitle = db.prepare("UPDATE search SET title=? WHERE rowid=?");
			let refreshed = 0;
			for (const row of rowsOf<TitleRow>(db.prepare("SELECT id,path,title,body FROM notes")).all()) {
				const title = noteDisplayTitle(row.body, row.path);
				if (title === row.title) continue;
				setTitle.run(title, row.id);
				setSearchTitle.run(tokenizeKnowledgeText(title).join(" "), row.id);
				refreshed++;
			}
			if (refreshed) db.prepare("UPDATE meta SET value=value+1 WHERE key='revision'").run();
			db.prepare("INSERT OR REPLACE INTO meta VALUES('titlePolicy',1)").run();
			db.exec("COMMIT");
		} catch {
			db.exec("ROLLBACK");
		}
	}
	const semanticColumns = new Set(
		rowsOf<{ name: string }>(db.prepare("PRAGMA table_info(semantic_chunks)"))
			.all()
			.map((column) => column.name),
	);
	if (!semanticColumns.has("start_char"))
		db.exec("ALTER TABLE semantic_chunks ADD COLUMN start_char INTEGER");
	if (!semanticColumns.has("end_char")) db.exec("ALTER TABLE semantic_chunks ADD COLUMN end_char INTEGER");
	if (!semanticColumns.has("norm")) db.exec("ALTER TABLE semantic_chunks ADD COLUMN norm REAL");
	// KP5b — the filename column and its index; see `note-filename.ts`.
	ensureNoteFilenameColumn(db);
	if (semanticColumns.has("text")) {
		db.exec(`BEGIN IMMEDIATE;
	DROP INDEX IF EXISTS semantic_chunks_lookup;
	ALTER TABLE semantic_chunks RENAME TO semantic_chunks_legacy;
	CREATE TABLE semantic_chunks(
	 path TEXT NOT NULL, chunk_index INTEGER NOT NULL, hash TEXT NOT NULL, fingerprint TEXT NOT NULL,
	 mtime TEXT NOT NULL, vector BLOB NOT NULL, dimension INTEGER NOT NULL,
	 start_char INTEGER, end_char INTEGER, norm REAL,
	 PRIMARY KEY(path,chunk_index,hash,fingerprint)
	);
	INSERT INTO semantic_chunks(path,chunk_index,hash,fingerprint,mtime,vector,dimension)
	 SELECT path,chunk_index,hash,fingerprint,mtime,vector,dimension FROM semantic_chunks_legacy;
	DROP TABLE semantic_chunks_legacy;
	CREATE INDEX IF NOT EXISTS semantic_chunks_lookup ON semantic_chunks(fingerprint,hash,path);
	COMMIT;`);
	}
	// KP2 — rewrite the JSON text vectors as Float32 blobs; see vector-migration.ts.
	migrateVectorStorageOnOpen(migrationStore(db));
}
