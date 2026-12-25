import type { DatabaseSync } from "node:sqlite";
import { scopeMode as normalizeScopeMode, semanticScopePredicate } from "./index-search-scope.js";
import {
	cosineSimilarity,
	cosineWithQueryNorm,
	decodeVector,
	decodeVectorInto,
	squaredNorm,
	storedVectorNorm,
} from "./vector-codec.js";

const BATCH_SIZE = 1000;
const CHUNK_KEY = "chunks.path, chunks.chunk_index, chunks.hash, chunks.fingerprint";
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const hasMtimeCache = new WeakMap<DatabaseSync, boolean>();

function hasChunkMtimeColumn(db: DatabaseSync): boolean {
	const cached = hasMtimeCache.get(db);
	if (cached !== undefined) return cached;
	const cols = db.prepare("PRAGMA table_info(semantic_chunks)").all() as Array<{ name?: string }>;
	const present = cols.some((c) => c.name === "mtime");
	hasMtimeCache.set(db, present);
	return present;
}

function buildSelectEligible(includeMtime: boolean): string {
	const mtimeCol = includeMtime ? ", chunks.mtime" : "";
	return `SELECT ${CHUNK_KEY}${mtimeCol}, chunks.vector, chunks.dimension, chunks.norm,
		chunks.start_char, chunks.end_char, notes.title, notes.kind
	FROM semantic_chunks AS chunks INDEXED BY sqlite_autoindex_semantic_chunks_1
	CROSS JOIN notes ON notes.path = chunks.path AND notes.hash = chunks.hash
	WHERE chunks.fingerprint = ? AND notes.kind != 'explainer'`;
}
const ORDER_BATCH = `ORDER BY ${CHUNK_KEY} LIMIT ?`;

interface CandidateArgs {
	vector?: unknown;
	fingerprint?: unknown;
	project?: string | null;
	scopeMode?: unknown;
	projectAliases?: string[];
	limit?: number;
	minSimilarity?: unknown;
}

export interface SemanticCandidateObserver {
	batchSize?: number;
	onBatch?: (batch: { fetched: number; decoded: number }) => void;
}

type ChunkKey = [path: string, chunkIndex: number, hash: string, fingerprint: string];
type DecodeCounter = { decoded: number };

type ChunkRow = {
	path: string;
	chunk_index: number;
	hash: string;
	fingerprint: string;
	mtime?: string;
	vector: Uint8Array | string;
	dimension: number;
	norm: number | null;
	start_char: number | null;
	end_char: number | null;
	title: string;
	kind: string;
};

function float32VectorNorm(vector: Float32Array): number {
	let sum = 0;
	for (let index = 0; index < vector.length; index++) {
		const component = vector[index];
		sum += component * component;
	}
	return Math.sqrt(sum);
}

function fastCosineFloat32(
	query: readonly number[],
	querySquaredNorm: number,
	stored: Float32Array,
	storedNorm: number,
): number {
	let dot = 0;
	for (let i = 0; i < query.length; i++) dot += query[i] * stored[i];
	return Number.isFinite(dot) ? dot / Math.sqrt(querySquaredNorm * storedNorm * storedNorm) : Number.NaN;
}

function scoreChunk(
	row: ChunkRow,
	query: readonly number[],
	querySquaredNorm: number,
	decodeBuffer: Float32Array,
	counter: DecodeCounter,
): number {
	if (row.dimension !== query.length) return Number.NaN;
	const stored = { bytes: row.vector, dimension: row.dimension };
	try {
		counter.decoded += 1;
		if (
			IS_LITTLE_ENDIAN &&
			typeof row.vector !== "string" &&
			row.vector.byteLength === row.dimension * 4 &&
			row.vector.byteOffset % 4 === 0
		) {
			const view = new Float32Array(row.vector.buffer, row.vector.byteOffset, row.dimension);
			const norm =
				typeof row.norm === "number" && Number.isFinite(row.norm) ? row.norm : float32VectorNorm(view);
			return fastCosineFloat32(query, querySquaredNorm, view, norm);
		}
		if (decodeVectorInto(stored, decodeBuffer)) {
			const norm =
				typeof row.norm === "number" && Number.isFinite(row.norm)
					? row.norm
					: float32VectorNorm(decodeBuffer);
			return cosineWithQueryNorm(query, querySquaredNorm, decodeBuffer, norm);
		}
		const vector = decodeVector(stored);
		if (vector.length !== query.length) return Number.NaN;
		return cosineSimilarity(query, vector, storedVectorNorm(vector, stored, row.norm));
	} catch {
		return Number.NaN;
	}
}

function toCandidate(row: ChunkRow, score: number) {
	return {
		path: row.path,
		title: row.title,
		hash: row.hash,
		kind: row.kind,
		score,
		...(row.mtime ? { mtime: row.mtime } : {}),
		chunkIndex: row.chunk_index,
		startChar: row.start_char,
		endChar: row.end_char,
	};
}

export function semanticCandidates(
	db: DatabaseSync,
	args: CandidateArgs,
	observer: SemanticCandidateObserver = {},
) {
	const batchSize = observer.batchSize ?? BATCH_SIZE;
	if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("Invalid semantic batch size");
	if (
		!Array.isArray(args.vector) ||
		!args.vector.length ||
		args.vector.some(
			(component) =>
				typeof component !== "number" || !Number.isFinite(component) || Math.abs(component) > 1_000_000,
		)
	)
		throw new Error("Invalid semantic query vector");
	const fingerprint = String(args.fingerprint || "");
	if (!fingerprint || fingerprint.length > 300) throw new Error("Invalid semantic fingerprint");
	const minSimilarity = args.minSimilarity === undefined ? 0.45 : args.minSimilarity;
	if (
		typeof minSimilarity !== "number" ||
		!Number.isFinite(minSimilarity) ||
		minSimilarity < 0 ||
		minSimilarity > 1
	)
		throw new Error("Invalid semantic similarity threshold");
	const query: number[] = args.vector;
	const querySquaredNorm = squaredNorm(query);
	const decodeBuffer = new Float32Array(query.length);
	const limit = Math.max(1, Math.min(24, Math.floor(args.limit || 5)));
	const scope = semanticScopePredicate(normalizeScopeMode(args.scopeMode), args.project, args.projectAliases);
	const selectEligible = `${buildSelectEligible(hasChunkMtimeColumn(db))} AND (${scope.where})`;
	const first = db.prepare(`${selectEligible} ${ORDER_BATCH}`);
	const next = db.prepare(`${selectEligible} AND (${CHUNK_KEY}) > (?, ?, ?, ?) ${ORDER_BATCH}`);
	const best = new Map<string, ReturnType<typeof toCandidate>>();
	let scanned = 0;
	let cursor: ChunkKey | undefined;
	for (;;) {
		const counter = { decoded: 0 };
		let rows: ChunkRow[];
		if (cursor) rows = next.all(fingerprint, ...scope.values, ...cursor, batchSize) as ChunkRow[];
		else rows = first.all(fingerprint, ...scope.values, batchSize) as ChunkRow[];
		scanned += rows.length;
		for (const row of rows) {
			const score = scoreChunk(row, query, querySquaredNorm, decodeBuffer, counter);
			if (!Number.isFinite(score) || score < minSimilarity) continue;
			const current = best.get(row.path);
			if (!current || score > current.score) best.set(row.path, toCandidate(row, score));
		}
		observer.onBatch?.({ fetched: rows.length, decoded: counter.decoded });
		if (rows.length < batchSize) break;
		const last = rows.at(-1);
		if (!last) break;
		cursor = [last.path, last.chunk_index, last.hash, last.fingerprint];
	}
	const items = [...best.values()]
		.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
		.slice(0, limit);
	return { items, partial: false, scanned, totalEligible: scanned, nextCursor: null };
}
