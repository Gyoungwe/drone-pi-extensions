import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { categoryRowLoader, createCategoryViews } from "./category-views.js";
import { allowedSegment, canRead, noteScope, snippet, validateNote } from "./files.js";
import { createRevisionCache } from "./graph-cache.js";
import { backlinkContext } from "./graph-retrieval.js";
import { buildKnowledgeGraph, type GraphNoteRow, type LinkRow } from "./index-graph.js";
import type { KnowledgeIndexFiles, KnowledgeIndexTransport } from "./index-runtime-ports.js";
import {
	type CountRow,
	errorMessage,
	type IndexRequestArgs,
	initializeIndexSchema,
	linkResolverDatabase,
	rowsOf,
	semanticScanDatabase,
	type ValueRow,
} from "./index-runtime-schema.js";
import { createLinkResolver } from "./link-resolver.js";
import { noteCategory, noteCategoryCount } from "./note-category.js";
import { prepareNote } from "./note-write.js";
import {
	applyUpdate,
	createNoteWriteSink,
	type NoteUpdate,
	type NoteWriteRuntime,
	type StoredNote,
} from "./note-write-runtime.js";
import { type ReconcileBatchSink, reconcileInBatches } from "./reconcile-batch.js";
import { buildKnowledgeSearchExpression, tokenizeKnowledgeText } from "./search-policy.js";
import { semanticCandidates } from "./semantic-candidates.js";
import type { SemanticView } from "./semantic-model.js";
import { createSemanticScanState, scanSemanticBatch } from "./semantic-scan.js";
import { encodeVector, vectorNorm } from "./vector-codec.js";
import { createWriteBatcher } from "./write-batch.js";

/**
 * The statement that writes one note row.
 *
 * KP4 — the cold path runs this once per note, so it is prepared once and
 * reused.
 */
const UPSERT_NOTE = [
	"INSERT INTO notes(path,title,body,hash,signature,scope,kind,bytes,filename) VALUES(?,?,?,?,?,?,?,?,?)",
	"ON CONFLICT(path) DO UPDATE SET title=excluded.title,body=excluded.body,hash=excluded.hash,",
	"signature=excluded.signature,scope=excluded.scope,kind=excluded.kind,bytes=excluded.bytes,filename=excluded.filename",
].join(" ");

/** The last path segment; split always yields at least one element. */
const leafName = (path: string) => path.split("/").at(-1) ?? "";

/** One algorithm shared by the native worker and the Desktop resource process. */
export async function createKnowledgeIndexRuntime(
	options: { database: string; reconcileMs?: number; backgroundReconcile?: boolean },
	files: KnowledgeIndexFiles,
	transport: KnowledgeIndexTransport,
) {
	await mkdir(dirname(options.database), { recursive: true, mode: 0o700 });
	const db = new DatabaseSync(options.database, { timeout: 1500 });
	initializeIndexSchema(db);
	const readRevision = () =>
		Number(rowsOf<ValueRow>(db.prepare("SELECT value FROM meta WHERE key='revision'")).one().value);
	let revision = readRevision();
	let scan: Promise<void> | null = null,
		coverage = "uninitialized",
		lastReconciledAt: string | null = null,
		watching = false,
		timer: NodeJS.Timeout | null = null,
		_closed = false;
	let fullScanRequested = false;
	const activeRequests = new Set<Promise<unknown>>();
	const flushes = new Set<Promise<void>>();
	let closePromise: Promise<void> | undefined;
	const dirty = new Set<string>(),
		inflight = new Map<string, Promise<StoredNote | null>>();
	const stats = {
		bodyReads: 0,
		metadataChecks: 0,
		reconciliations: 0,
		changes: 0,
		searches: 0,
		// KP4 — the number of transactions the write path committed.  A cold
		// index used to commit one transaction per note; the count is what
		// the guard pins, because it does not change with the machine.
		transactions: 0,
	};
	const graphSnapshots = createRevisionCache<Record<string, unknown>>();
	const statements = {
		get: rowsOf<StoredNote>(db.prepare("SELECT * FROM notes WHERE path=?")),
		count: rowsOf<CountRow>(db.prepare("SELECT count(*) count FROM notes")),
		removeFts: db.prepare("DELETE FROM search WHERE rowid=?"),
		remove: db.prepare("DELETE FROM notes WHERE path=?"),
		links: db.prepare("DELETE FROM links WHERE source=?"),
		addLink: db.prepare("INSERT OR IGNORE INTO links VALUES(?,?)"),
		problem: db.prepare("INSERT OR REPLACE INTO problems VALUES(?,?)"),
		clearProblem: db.prepare("DELETE FROM problems WHERE path=?"),
		semanticDelete: db.prepare("DELETE FROM semantic_chunks WHERE path=?"),
		job: db.prepare(
			"INSERT INTO jobs VALUES(?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,updated=excluded.updated",
		),
		// KP4 — the cold path runs these once per note, so they are prepared
		// once and reused.  Re-preparing a statement costs a parse per note.
		upsertNote: db.prepare(UPSERT_NOTE),
		insertSearch: db.prepare("INSERT INTO search(rowid,title,terms) VALUES(?,?,?)"),
		setSignature: db.prepare("UPDATE notes SET signature=? WHERE path=?"),
		dependents: rowsOf<{ source: string }>(db.prepare("SELECT source FROM links WHERE target=?")),
		revision: rowsOf<ValueRow>(db.prepare("SELECT value FROM meta WHERE key='revision'")),
		bumpRevision: rowsOf<ValueRow>(
			db.prepare("UPDATE meta SET value=value+1 WHERE key='revision' RETURNING value"),
		),
	};
	function bump() {
		revision = Number(statements.bumpRevision.one().value);
	}
	function job(kind: string, path: string, scope: string) {
		statements.job.run(`${kind}:${path}`, kind, path, scope, revision, new Date().toISOString());
	}
	let uiTimer: NodeJS.Timeout | null = null;
	function signalUiChange() {
		if (_closed || uiTimer) return;
		uiTimer = setTimeout(() => {
			uiTimer = null;
			transport.send({ uiChanged: true });
		}, 500);
		uiTimer.unref();
	}
	function changed(path: string, previous: StoredNote | null) {
		signalUiChange();
		stats.changes++;
		const scope = noteScope(path);
		if (!/(?:^|\/)(?:Index|Context|Home)\.md$/i.test(path)) {
			job(
				"navigation",
				scope === "shared"
					? path.startsWith("Wiki/")
						? "Wiki/Index.md"
						: "Library/Index.md"
					: `Projects/${scope}/Index.md`,
				scope,
			);
			// New evidence is searchable immediately; semantic Wiki consolidation is a separate pending item.
			if (!/(?:^|\/)Wiki\//.test(path)) job("evidence-review", path, scope);
		}
		const dependents = statements.dependents.all(path);
		for (const { source } of dependents)
			if (/(?:^|\/)Wiki\//.test(source) && !source.endsWith("/Index.md"))
				job("wiki-review", source, noteScope(source));
		if (previous && previous.scope !== scope)
			job("navigation", `Projects/${previous.scope}/Index.md`, previous.scope);
	}
	/**
	 * Reads a note and works out what its write needs.
	 *
	 * This phase does the filesystem work and awaits; it holds no lock and
	 * touches no transaction.
	 */
	async function prepareUpdate(path: string, force: boolean): Promise<NoteUpdate> {
		const previous = statements.get.get(path) ?? null;
		try {
			stats.metadataChecks++;
			const info = await files.inspect(path);
			if (!force && previous?.signature === info.signature) return { kind: "unchanged", path, previous };
			const file = await files.read(path);
			stats.bodyReads++;
			if (previous?.hash === file.hash) return { kind: "signature", path, previous, file };
			return { kind: "write", path, note: prepareNote(path, previous, file) };
		} catch (error) {
			return { kind: "remove", path, previous, error: error as NodeJS.ErrnoException }; // a failed fs read
		}
	}

	/**
	 * KP4 — the note write is split into a prepare phase and an apply phase,
	 * so the reconcile can group several notes into one transaction.
	 */
	const writeRuntime: NoteWriteRuntime = {
		statements,
		bump: () => bump(),
		changed: (path, previous) => changed(path, previous),
	};
	const writeSink = createNoteWriteSink(writeRuntime);

	/**
	 * Reads one note and writes it.
	 *
	 * The note is read outside the transaction and written inside it, so the
	 * transaction is held for the statements alone.
	 */
	async function updatePath(path: string, force = false) {
		validateNote(path);
		const running = inflight.get(path);
		if (running) return running;
		const task = (async () => {
			const update = await prepareUpdate(path, force);
			const batcher = createWriteBatcher((sql) => db.exec(sql));
			const transaction = batcher.begin();
			try {
				const row = applyUpdate(update, transaction, writeRuntime, writeSink);
				batcher.commit();
				stats.transactions++;
				return row;
			} catch (error) {
				batcher.rollback();
				revision = Number(statements.revision.one().value);
				throw error;
			}
		})();
		inflight.set(path, task);
		try {
			return await task;
		} finally {
			if (inflight.get(path) === task) inflight.delete(path);
		}
	}
	async function* walk(directory: string, prefix = ""): AsyncGenerator<string> {
		for (const entry of await files.list(directory)) {
			if (!allowedSegment(entry.name) || entry.kind === "symlink") continue;
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.kind === "directory") yield* walk(path, path);
			else if (entry.kind === "file" && path.endsWith(".md")) yield path;
		}
	}
	function beginReconcile(force = false) {
		if (_closed) return Promise.resolve();
		if (scan) return scan;
		const priorRevision = revision;
		const priorCoverage = coverage;
		coverage = "indexing";
		stats.reconciliations++;
		scan = (async () => {
			const seen = new Set<string>(),
				initial = rowsOf<{ path: string }>(db.prepare("SELECT path FROM notes")).all();
			let n = 0,
				interrupted = false;
			// KP4 — the cold path groups its notes into one transaction
			// instead of one transaction per note.
			//
			// The notes are *prepared* first — that phase reads the
			// filesystem and awaits — and only then applied, so the
			// transaction is held for the statements alone and never spans
			// an `await`.  A note the user changed while the app was running
			// is therefore never rolled back with a batch.
			const sink: ReconcileBatchSink<NoteUpdate> = {
				prepare: (path) => prepareUpdate(path, force),
				apply: (update, transaction) => applyUpdate(update, transaction, writeRuntime, writeSink),
				problem: (path, message) => statements.problem.run(path, message),
				committed: () => stats.transactions++,
				exec: (sql) => db.exec(sql),
			};
			try {
				// The walk is consumed once: the batcher reads each path and
				// the seen set records it as it goes.
				await reconcileInBatches(walk(""), {
					...sink,
					prepare: async (path) => {
						seen.add(path);
						return prepareUpdate(path, force);
					},
				});
			} catch (error) {
				interrupted = true;
				statements.problem.run("<inventory>", errorMessage(error));
			}
			if (!interrupted) {
				statements.clearProblem.run("<inventory>");
				const removed = (async function* () {
					for (const { path } of initial) if (!seen.has(path)) yield path;
				})();
				await reconcileInBatches(removed, { ...sink, prepare: (path) => prepareUpdate(path, true) });
				lastReconciledAt = new Date().toISOString();
			}
			coverage = interrupted ? "partial" : "ready";
			// A read-triggered reconciliation must not cause an endless UI refresh loop.
			if (revision !== priorRevision || coverage !== priorCoverage) signalUiChange();
		})().finally(() => {
			scan = null;
		});
		return scan;
	}
	function flushDirty(limit = 32) {
		if (_closed) return Promise.resolve();
		const task = flushDirtyBatch(limit);
		flushes.add(task);
		void task.then(
			() => flushes.delete(task),
			() => flushes.delete(task),
		);
		return task;
	}
	async function flushDirtyBatch(limit: number) {
		// Debounced batches are coalesced by path. Requests yield between notes.
		const paths = [...dirty].slice(0, limit);
		for (let i = 0; i < paths.length; i++) {
			dirty.delete(paths[i]);
			try {
				await updatePath(paths[i]);
			} catch {
				/* surfaced by status */
			}
			if (i % 16 === 15) await yieldTurn();
		}
		if (dirty.size) schedule();
		if (fullScanRequested && !scan) {
			fullScanRequested = false;
			void beginReconcile();
		}
	}
	function schedule() {
		if (_closed || timer) return;
		timer = setTimeout(() => {
			timer = null;
			void flushDirty();
		}, 150);
		timer.unref();
	}
	let watcher: { close(): void } | undefined;
	if (files.watch)
		try {
			watcher = await files.watch(
				(name) => {
					if (_closed) return;
					const path = name?.toString().replaceAll("\\", "/");
					if (path?.endsWith(".md")) {
						try {
							validateNote(path);
							dirty.add(path);
						} catch {
							return;
						}
					} else if (!path || path.split("/").every(allowedSegment)) fullScanRequested = true;
					schedule();
				},
				(error) => {
					if (_closed) return;
					watching = false;
					statements.problem.run("<watcher>", errorMessage(error));
				},
			);
			watching = true;
		} catch (error) {
			statements.problem.run("<watcher>", errorMessage(error));
		}
	const reconcileTimer =
		options.backgroundReconcile === false
			? null
			: setInterval(() => {
					if (!scan) void beginReconcile();
				}, options.reconcileMs || 120000);
	reconcileTimer?.unref();
	function closeWorker() {
		if (closePromise) return closePromise;
		_closed = true;
		if (timer) clearTimeout(timer);
		if (uiTimer) clearTimeout(uiTimer);
		if (reconcileTimer) clearInterval(reconcileTimer);
		watcher?.close();
		watching = false;
		fullScanRequested = false;
		closePromise = (async () => {
			// Stop accepting work, then drain every SQLite user before releasing WAL handles.
			await Promise.allSettled([...activeRequests, ...flushes, ...inflight.values(), scan]);
			dirty.clear();
			db.close();
		})();
		return closePromise;
	}
	function status() {
		revision = readRevision();
		return {
			revision,
			coverage,
			noteCount: Number(statements.count.one().count),
			lastReconciledAt,
			watching,
			pendingChanges: dirty.size,
			jobs: Number(rowsOf<CountRow>(db.prepare("SELECT count(*) count FROM jobs")).one().count),
			problems: db.prepare("SELECT * FROM problems ORDER BY path LIMIT 20").all(),
			categoryCounts: categoryCounts(),
			stats: {
				...stats,
				categoryScans: noteCategoryCount(),
				// KP5b — the plan the bare-link lookup runs under.
				linkLookupPlan: linkResolver.lookupPlan(),
			},
			semantic: {
				vectors: Number(
					rowsOf<CountRow>(db.prepare("SELECT count(*) count FROM semantic_chunks")).one().count,
				),
				paths: Number(
					rowsOf<CountRow>(db.prepare("SELECT count(DISTINCT path) count FROM semantic_chunks")).one().count,
				),
			},
		};
	}
	const categoryViews = createCategoryViews(() => revision);
	const semanticScanState = createSemanticScanState();
	/** The notes the category cache reads; see `category-views.ts`. */
	const categoryRows = categoryRowLoader(() =>
		db.prepare("SELECT path,title,kind,body,signature FROM notes WHERE kind IN ('note','wiki')").all(),
	);
	function categoryCounts(project?: string | null) {
		return categoryViews.counts(categoryRows, project);
	}
	function semanticStatus(fingerprint: string | null = null, project: string | null = null) {
		if (!fingerprint) return { vectors: 0, paths: 0, coverage: "unconfigured" };
		const scope = project || "";
		const row = rowsOf<{ vectors: number; paths: number }>(
			db.prepare(`SELECT count(*) vectors,count(DISTINCT s.path) paths
	    FROM semantic_chunks s JOIN notes n ON n.path=s.path AND n.hash=s.hash
	    WHERE s.fingerprint=? AND (n.scope='shared' OR n.scope=?) AND n.kind NOT IN ('navigation','explainer')`),
		).one(fingerprint, scope);
		return { vectors: Number(row.vectors), paths: Number(row.paths), fingerprint, project: scope };
	}
	function pending(project: string | null | undefined, limit = 20, kind: string | null = null) {
		return db
			.prepare(
				"SELECT * FROM jobs WHERE (scope='shared' OR scope=?) AND (? IS NULL OR kind=?) ORDER BY updated DESC LIMIT ?",
			)
			.all(project || "", kind, kind, limit);
	}
	/** Most recent notes per home category (the same classification as categoryCounts). */
	async function recentByCategory(project: string | null | undefined, limit = 10) {
		await flushDirty();
		return categoryViews.recent(categoryRows, project || undefined, limit);
	}
	async function recentNotes(project: string | null | undefined, limit = 8) {
		// A deposit writes the Vault file before the watcher callback arrives.  Flush
		// that bounded dirty batch here so the human-facing overview never shows an
		// empty list while status already reports the new note count.
		await flushDirty();
		const scope = project || "";
		const rows = rowsOf<Pick<StoredNote, "path" | "title" | "kind" | "signature">>(
			db.prepare(
				"SELECT path,title,kind,signature FROM notes WHERE (scope='shared' OR scope=?) AND kind IN ('note','wiki')",
			),
		).all(scope);
		return rows
			.map((row) => ({
				path: row.path,
				title: row.title,
				kind: row.kind,
				updatedAt: Number.parseFloat(String(row.signature).split(":", 1)[0]) || 0,
			}))
			.sort((left, right) => right.updatedAt - left.updatedAt || left.path.localeCompare(right.path))
			.slice(0, Math.max(1, Math.min(24, Math.floor(limit || 8))));
	}
	async function read(input: unknown, project: string | null | undefined, options: IndexRequestArgs) {
		const path = validateNote(input); // returns its argument unchanged
		if (!canRead(path, project ?? null)) throw new Error("Note is outside shared/current-project scope");
		const row = await updatePath(path);
		if (!row) return { path, missing: true, revision };
		const part = snippet(row.body, options);
		const reviewAt = row.body.split("\n").findIndex((line) => /^## Human review\s*$/i.test(line));
		const humanReview =
			reviewAt >= 0
				? snippet(row.body, { startLine: reviewAt + 1, maxChars: options.reviewMaxChars || 1600 })
				: null;
		return {
			path,
			hash: row.hash,
			title: row.title,
			kind: row.kind,
			category: noteCategory(row),
			revision,
			...part,
			humanReview,
			pending: db.prepare("SELECT kind,revision FROM jobs WHERE path=?").all(path),
		};
	}
	async function search(args: IndexRequestArgs) {
		stats.searches++;
		if (options.backgroundReconcile === false) await beginReconcile();
		else if (coverage === "uninitialized") void beginReconcile();
		await flushDirty();
		const expression = buildKnowledgeSearchExpression(args.query);
		const limit = Math.max(1, Math.min(12, Math.floor(args.limit || 5)));
		const kindFilter = args.wikiOnly
			? "AND n.kind='wiki'"
			: args.explainerOnly
				? "AND n.kind='explainer'"
				: "AND n.kind!='explainer'";
		// Keep selective FTS matches as the outer loop; a scope-first join probes FTS once per note.
		const rows = rowsOf<Pick<StoredNote, "path" | "title" | "hash" | "kind" | "body"> & { rank: number }>(
			db.prepare(`SELECT n.path,n.title,n.hash,n.kind,n.body,bm25(search,6.0,1.0) rank
	    FROM search CROSS JOIN notes n ON n.id=search.rowid
	    WHERE search MATCH ? AND (n.scope='shared' OR n.scope=?) ${kindFilter}
	    ORDER BY rank,n.path LIMIT ?`),
		).all(expression, args.project || "", limit * 2);
		const hits = [];
		let staleCandidates = 0;
		for (const item of rows) {
			if (hits.length >= limit) break;
			let current;
			try {
				current = await updatePath(item.path);
			} catch {
				continue;
			}
			if (!current || current.hash !== item.hash) {
				staleCandidates++;
				continue;
			} // never emit stale cached snippets
			const lower = current.body.normalize("NFKC").toLowerCase();
			const needle = String(args.query).normalize("NFKC").toLowerCase();
			let at = lower.indexOf(needle);
			if (at < 0)
				at =
					tokenizeKnowledgeText(args.query)
						.map((t) => lower.indexOf(t))
						.find((i) => i >= 0) ?? 0;
			const startLine = Math.max(1, current.body.slice(0, at).split("\n").length - 2);
			const part = snippet(current.body, { startLine, maxChars: 1600 });
			hits.push({
				path: item.path,
				title: item.title,
				hash: current.hash,
				kind: item.kind,
				rank: item.rank,
				...part,
			});
		}
		return {
			query: args.query,
			hits,
			...status(),
			pendingMaintenance: pending(args.project, 8),
			staleCandidates,
			complete:
				staleCandidates === 0 &&
				coverage === "ready" &&
				dirty.size === 0 &&
				rowsOf<CountRow>(db.prepare("SELECT count(*) count FROM problems")).one().count === 0,
			warning:
				coverage === "ready" ? null : "Index is still being reconciled; zero hits are not proof of absence.",
		};
	}

	async function hydrateCandidates(args: IndexRequestArgs) {
		const candidates = Array.isArray(args.candidates)
			? args.candidates.slice(0, 24)
			: Array.isArray(args.paths)
				? [...new Set(args.paths)].slice(0, 24).map((path) => ({ path }))
				: [];
		const limit = Math.max(1, Math.min(12, Math.floor(args.limit || 5)));
		const hits = [];
		for (const candidate of candidates) {
			if (hits.length >= limit || typeof candidate?.path !== "string") break;
			let path;
			try {
				path = validateNote(candidate.path);
				if (!canRead(path, args.project ?? null)) continue;
			} catch {
				continue;
			}
			let current;
			try {
				current = await updatePath(path);
			} catch {
				continue;
			}
			if (!current || current.kind === "explainer" || (candidate.hash && candidate.hash !== current.hash))
				continue;
			const startChar = Number.isInteger(candidate.startChar) ? candidate.startChar : -1;
			const startLine =
				startChar >= 0 && startChar <= current.body.length
					? current.body.slice(0, startChar).split("\n").length
					: 1;
			const part = snippet(current.body, { startLine, maxChars: 1600 });
			hits.push({
				path,
				title: current.title,
				hash: current.hash,
				kind: current.kind,
				rank: null,
				...(Number.isInteger(candidate.chunkIndex) ? { chunkIndex: candidate.chunkIndex } : {}),
				...part,
			});
		}
		return { hits };
	}
	async function semanticBatch(args: IndexRequestArgs) {
		const fingerprint = String(args.fingerprint || "");
		if (!fingerprint || fingerprint.length > 300) throw new Error("Invalid semantic fingerprint");
		const limit = Math.max(1, Math.min(16, Math.floor(args.limit || 8)));
		const chunkChars = Math.max(256, Math.min(8_000, Math.floor(args.chunkChars || 1200)));
		const scope = args.project || "";
		const scan = await scanSemanticBatch(
			semanticScanState,
			semanticScanDatabase(db),
			// The scan only hands project to canRead, where null and undefined both mean shared-only.
			{ fingerprint, project: args.project ?? undefined, scope, revision, limit, chunkChars },
			{
				canRead: (path, project) => canRead(path, project ?? null),
				updatePath,
				isStored: (path, chunkIndex, hash, fp) =>
					Boolean(
						db
							.prepare(
								"SELECT 1 FROM semantic_chunks WHERE path=? AND chunk_index=? AND hash=? AND fingerprint=? LIMIT 1",
							)
							.get(path, chunkIndex, hash, fp),
					),
			},
		);
		return { items: scan.items, partial: scan.partial, nextCursor: null };
	}
	function semanticStore(args: IndexRequestArgs) {
		const fingerprint = String(args.fingerprint || "");
		if (!fingerprint || fingerprint.length > 300 || !Array.isArray(args.items) || args.items.length > 32)
			throw new Error("Invalid semantic storage request");
		let dimension: number | null = null;
		db.exec("BEGIN IMMEDIATE");
		try {
			for (const item of args.items) {
				const row = statements.get.get(item.path);
				if (
					!row ||
					row.hash !== item.hash ||
					row.signature !== item.mtime ||
					!Array.isArray(item.vector) ||
					!Number.isInteger(item.chunkIndex) ||
					item.chunkIndex < 0
				)
					throw new Error("Semantic batch is stale");
				const vector = item.vector;
				if (
					!vector.length ||
					vector.length > 16_384 ||
					vector.some((n: unknown) => typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > 1_000_000)
				)
					throw new Error("Invalid semantic vector");
				let norm = 0;
				for (const value of vector) {
					norm += value * value;
					if (!Number.isFinite(norm) || norm > 1e18) throw new Error("Invalid semantic vector norm");
				}
				if (!(norm > 0)) throw new Error("Invalid semantic vector norm");
				if (dimension === null) dimension = vector.length;
				if (vector.length !== dimension) throw new Error("Semantic batch dimensions do not match");
				const meta = db.prepare("SELECT dimension FROM semantic_meta WHERE fingerprint=?").get(fingerprint);
				if (meta && Number(meta.dimension) !== vector.length)
					throw new Error("Semantic fingerprint dimension mismatch");
				db.prepare(
					"INSERT OR REPLACE INTO semantic_chunks(path,chunk_index,hash,fingerprint,mtime,vector,dimension,start_char,end_char,norm) VALUES(?,?,?,?,?,?,?,?,?,?)",
				).run(
					item.path,
					item.chunkIndex,
					item.hash,
					fingerprint,
					item.mtime,
					encodeVector(vector),
					vector.length,
					Number.isInteger(item.startChar) ? item.startChar : null,
					Number.isInteger(item.endChar) ? item.endChar : null,
					vectorNorm(vector),
				);
			}
			if (dimension !== null)
				db.prepare(
					"INSERT INTO semantic_meta(fingerprint,dimension) VALUES(?,?) ON CONFLICT(fingerprint) DO UPDATE SET dimension=excluded.dimension",
				).run(fingerprint, dimension);
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
		return status();
	}
	// KP5b — a bare `[[name]]` link is resolved through the filename index
	// rather than by matching every path.  See `link-resolver.ts`.
	const linkResolver = createLinkResolver(linkResolverDatabase(db), canRead);
	const resolveLinkTarget = linkResolver.resolve;
	function noteTitle(path: string) {
		return (
			rowsOf<{ title: string }>(db.prepare("SELECT title FROM notes WHERE path=?")).get(path)?.title ||
			leafName(path).slice(0, -3)
		);
	}
	/** 一篇笔记的出链与反链（双向链接）；反链同时匹配全路径和只写笔记名的链接 */
	async function noteLinks(args: IndexRequestArgs) {
		await flushDirty();
		const path = validateNote(String(args.path || ""));
		// 0.2 callers omit project for their historical whole-Vault view. Remove
		// this unscoped mode after all old host consumers leave the facade.
		const project = args.project;
		if (project !== undefined && !canRead(path, project))
			throw new Error("Note is outside shared/current-project scope");
		const outgoing = [];
		for (const { target } of rowsOf<{ target: string }>(
			db.prepare("SELECT target FROM links WHERE source=? ORDER BY target"),
		).all(path)) {
			if (project !== undefined && !canRead(target, project)) continue;
			const resolved = resolveLinkTarget(target, project);
			outgoing.push(
				resolved
					? { path: resolved, title: noteTitle(resolved), exists: true }
					: { path: target, title: leafName(target).slice(0, -3), exists: false },
			);
		}
		const name = leafName(path);
		// A bare [[name]] link counts as a backlink only when that name resolves uniquely to this note.
		const targets = resolveLinkTarget(name, project) === path ? [path, name] : [path, path];
		const incoming = rowsOf<{ source: string }>(
			db.prepare("SELECT DISTINCT source FROM links WHERE target=? OR target=? ORDER BY source LIMIT 200"),
		)
			.all(...targets)
			.map(({ source }) => source)
			.filter((source) => source !== path && (project === undefined || canRead(source, project)))
			.map((source) => ({ path: source, title: noteTitle(source), exists: true }));
		return { path, title: noteTitle(path), outgoing, incoming, revision };
	}
	/** 1-hop neighbors (outgoing + backlinks) of seed notes for graph-augmented retrieval; scope-filtered. */
	async function graphNeighbors(args: IndexRequestArgs) {
		await flushDirty();
		const project = args.project || "";
		const seeds = (Array.isArray(args.paths) ? args.paths : []).slice(0, 6).map(String);
		const per = Math.max(1, Math.min(12, Math.floor(args.perSeed || 8)));
		type NeighborRow = Pick<StoredNote, "path" | "title" | "kind" | "hash" | "body" | "scope">;
		const noteRow = rowsOf<NeighborRow>(
			db.prepare("SELECT path,title,kind,hash,body,scope FROM notes WHERE path=?"),
		);
		const visible = (row: NeighborRow | undefined): row is NeighborRow =>
			Boolean(
				row &&
					(row.kind === "note" || row.kind === "wiki") &&
					(row.scope === "shared" || row.scope === project),
			);
		const degreeOf = (path: string) => {
			const name = leafName(path);
			const out = rowsOf<{ c: number }>(db.prepare("SELECT COUNT(*) c FROM links WHERE source=?")).one(
				path,
			).c;
			const inc = rowsOf<{ c: number }>(
				db.prepare("SELECT COUNT(DISTINCT source) c FROM links WHERE target=? OR target=?"),
			).one(path, name).c;
			return out + inc;
		};
		const items = [];
		for (const seed of seeds) {
			let seedPath;
			try {
				seedPath = validateNote(seed);
			} catch {
				continue;
			}
			const seedRow = noteRow.get(seedPath);
			if (!visible(seedRow)) continue;
			const found = new Map<string, { direction: string }>();
			for (const { target } of rowsOf<{ target: string }>(
				db.prepare("SELECT target FROM links WHERE source=? ORDER BY target LIMIT 64"),
			).all(seedPath)) {
				const resolved = resolveLinkTarget(target);
				if (resolved && resolved !== seedPath && !found.has(resolved))
					found.set(resolved, { direction: "outgoing" });
			}
			const name = leafName(seedPath);
			const targets = resolveLinkTarget(name) === seedPath ? [seedPath, name] : [seedPath, seedPath];
			for (const { source } of rowsOf<{ source: string }>(
				db.prepare("SELECT DISTINCT source FROM links WHERE target=? OR target=? ORDER BY source LIMIT 64"),
			).all(...targets))
				if (source !== seedPath && !found.has(source)) found.set(source, { direction: "backlink" });
			const rows = [];
			for (const [path, meta] of found) {
				const row = noteRow.get(path);
				if (!visible(row)) continue;
				rows.push({
					from: seedPath,
					path,
					title: row.title,
					kind: row.kind,
					hash: row.hash,
					direction: meta.direction,
					degree: degreeOf(path),
					...(meta.direction === "backlink" ? { context: backlinkContext(row.body, seedPath) } : {}),
				});
			}
			rows.sort((a, b) => b.degree - a.degree || a.path.localeCompare(b.path));
			items.push(...rows.slice(0, per));
		}
		return { items, revision };
	}
	/** 知识网络：保留旧 nodes/edges，并在可选字段中返回语义投影。 */
	async function knowledgeGraph(args: IndexRequestArgs) {
		await flushDirty();
		// Another request may have committed a revision while this worker was idle.
		// Read it after the flush so a cached snapshot never crosses an index boundary.
		revision = readRevision();
		const limit = Math.max(10, Math.min(5000, Math.floor(args.limit || 200)));
		const view: SemanticView = args.view === "all" ? "all" : "semantic";
		const mergeMirrors = args.mergeMirrors !== false;
		// 0.2 omitted-project callers retain whole-Vault view until host facade removal.
		const project = args.project;
		const scopeKey = project === undefined ? "legacy-all" : `project:${project || ""}`;
		const cacheKey = `${scopeKey}\u0000${view}\u0000${limit}\u0000${mergeMirrors ? "merge" : "raw"}`;
		const cached = graphSnapshots.get(revision, cacheKey);
		if (cached) return cached;
		const result = buildKnowledgeGraph(
			{
				readNotes: () =>
					rowsOf<GraphNoteRow>(db.prepare("SELECT path,title,kind,scope,body FROM notes")).all(),
				readLinks: () => rowsOf<LinkRow>(db.prepare("SELECT source,target FROM links")).all(),
				resolve: resolveLinkTarget,
			},
			{ project, limit, view, mergeMirrors, revision },
		);
		graphSnapshots.set(revision, cacheKey, result);
		return result;
	}
	async function dispatch(op: string, args: IndexRequestArgs) {
		if (op === "status") {
			// Publication rechecks at most one dirty batch. Duplicate watcher notifications
			// should not reject unchanged evidence; actual changes still advance revision.
			if (args.flushPending) await flushDirty();
			return { ...status(), semanticScoped: semanticStatus(args.fingerprint, args.project) };
		}
		if (op === "read") return read(args.path, args.project, args);
		if (op === "search") return search(args);
		if (op === "noteLinks") return noteLinks(args);
		if (op === "graph") return knowledgeGraph(args);
		if (op === "graphNeighbors") return graphNeighbors(args);
		if (op === "hydrateCandidates") return hydrateCandidates(args);
		if (op === "semanticBatch") return semanticBatch(args);
		if (op === "semanticStore") return semanticStore(args);
		if (op === "semanticCandidates") return semanticCandidates(db, args);
		if (op === "warm") {
			if (options.backgroundReconcile === false) await beginReconcile();
			else void beginReconcile();
			return status();
		}
		if (op === "reconcile") {
			const pendingScan = Boolean(scan);
			fullScanRequested = false;
			await beginReconcile(!!args.force);
			// An explicit reconcile must include files created while an earlier warm scan was running.
			if (pendingScan) await beginReconcile(!!args.force);
			await flushDirty();
			// A directory notification can start a follow-up scan during the dirty flush.
			if (scan) await scan;
			return status();
		}
		if (op === "changed") {
			for (const path of args.paths.slice(0, 100)) {
				const previous = statements.get.get(path);
				let signature = null;
				try {
					signature = (await files.inspect(path)).signature;
				} catch {}
				if (previous?.signature === signature && signature) continue;
				await updatePath(path, true);
				dirty.delete(path);
			}
			return status();
		}
		if (op === "enqueueNavigation") {
			const project = args.project;
			if (project && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(project)) throw new Error("Invalid project scope");
			if (project) job("navigation", `Projects/${project}/Index.md`, project);
			job("navigation", "Library/Index.md", "shared");
			return status();
		}
		if (op === "uiJobs") {
			const offset = Math.max(0, Math.min(100000, Math.floor(args.offset || 0))),
				limit = Math.max(1, Math.min(50, Math.floor(args.limit || 20)));
			const scope = args.project || "";
			const where = "(scope='shared' OR scope=?)";
			const total = Number(
				rowsOf<{ n: number }>(db.prepare(`SELECT count(*) n FROM jobs WHERE ${where}`)).one(scope).n,
			);
			const items = db
				.prepare(`SELECT * FROM jobs WHERE ${where} ORDER BY updated DESC,key LIMIT ? OFFSET ?`)
				.all(scope, limit, offset);
			return {
				items,
				total,
				offset,
				nextOffset: offset + items.length < total ? offset + items.length : null,
				revision,
			};
		}
		if (op === "recentNotes") return { items: await recentNotes(args.project, args.limit), revision };
		if (op === "recentByCategory")
			return {
				groups: await recentByCategory(args.project, args.limit),
				counts: categoryCounts(args.project),
				revision,
			};
		if (op === "jobs") return { ...status(), items: pending(args.project, 100, args.kind || null) };
		if (op === "completeJob") {
			db.prepare("DELETE FROM jobs WHERE key=? AND revision=?").run(args.key, args.revision);
			return status();
		}
		if (op === "navigation") {
			const scope = args.project || "shared";
			const filter =
				args.targetPath === "Wiki/Index.md"
					? "AND kind='wiki' AND path LIKE 'Wiki/%'"
					: args.targetPath === "Library/Index.md"
						? "AND path LIKE 'Library/%'"
						: "AND kind!='navigation'";
			return db
				.prepare(`SELECT path,title,kind FROM notes WHERE scope=? ${filter} ORDER BY path LIMIT 61`)
				.all(scope);
		}
		throw new Error("Unknown knowledge operation");
	}
	transport.onMessage(async ({ id, op, args = {} }) => {
		if (op === "close") {
			try {
				await closeWorker();
				transport.send({ id, result: { closed: true } });
				transport.close();
			} catch (error) {
				transport.send({ id, error: errorMessage(error) });
			}
			return;
		}
		if (_closed) {
			transport.send({ id, error: "Knowledge worker is closing" });
			return;
		}
		const task = dispatch(op, args as IndexRequestArgs); // plain JSON args the service built for this op
		activeRequests.add(task);
		try {
			const result = await task;
			transport.send({ id, result });
		} catch (error) {
			transport.send({ id, error: errorMessage(error) });
		} finally {
			activeRequests.delete(task);
		}
	});
	transport.send({ ready: true });

	return { close: closeWorker };
}
