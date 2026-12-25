/**
 * PM-508: Atomic merge-proposal applicator with zero partial-success data loss.
 * Strict order: (1) validate sources + ALL vectors against active fingerprint/dimension (0 disk writes),
 * (2) write merged memory + verify read-back + write vectors + verify count,
 * (3) archive source memories last; roll back files, history, and vectors on any failure.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mergeChronologyMany } from "./chronology.js";
import { contentHash, listMemoryDir, type MemoryEntry, type MemoryFile, readMemoryText } from "./entries.js";
import { atomicWrite, restoreMemoryText } from "./files.js";
import type { MemoryLocation } from "./locations.js";
import { HISTORY_FILE } from "./revisions.js";
import type { EmbeddingBatchResult, SleepMergeProposal } from "./sleep-hygiene.js";
import { openMemoryLayer, USER_AUTHOR } from "./store.js";

export type SleepMergeErrorCode =
	| "SOURCE_MISSING"
	| "BASELINE_MISMATCH"
	| "VECTOR_VALIDATION_FAILED"
	| "WRITE_FAILED"
	| "INDEX_WRITE_FAILED"
	| "COUNT_MISMATCH"
	| "ARCHIVE_FAILED";

export class SleepMergeError extends Error {
	constructor(
		readonly code: SleepMergeErrorCode,
		message: string,
	) {
		super(message);
		this.name = "SleepMergeError";
	}
}

export interface MergedVectorRecord {
	readonly file: string;
	readonly vector: Float32Array;
	readonly fingerprint: string;
	readonly dimension: number;
}

export interface MergeVectorWriter {
	readonly activeFingerprint: string;
	readonly activeDimension: number;
	readonly embedMergedEntries: (entries: readonly MemoryEntry[]) => Promise<EmbeddingBatchResult>;
	readonly writeVectors: (records: readonly MergedVectorRecord[]) => Promise<{ readonly written: number }>;
	readonly rollbackVectors?: (files: readonly string[]) => Promise<void>;
}

export interface ApplyMergeProposalInput {
	readonly location: MemoryLocation;
	readonly proposal: SleepMergeProposal;
	readonly vectorWriter?: MergeVectorWriter;
	/** Optional override hook for testing/custom persistence of the merged entry. */
	readonly writeMergedEntry?: (
		entry: MemoryEntry,
		primaryFile: string,
	) => { readonly file: string; readonly revisionId: number };
}

export interface ApplyMergeProposalResult {
	readonly ok: true;
	readonly proposalId: string;
	readonly mergedFiles: readonly string[];
	readonly archivedFiles: readonly string[];
	readonly revisionIds: readonly number[];
	readonly preservedSentAt?: string;
	readonly vectorCount: number;
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
function fail(code: SleepMergeErrorCode, message: string): never {
	throw new SleepMergeError(code, message);
}

interface RollbackContext {
	readonly dir: string;
	readonly snapshots: ReadonlyMap<string, string>;
	readonly historySnapshot: string | null;
	readonly writer?: MergeVectorWriter;
}

function validateVectors(
	batch: EmbeddingBatchResult,
	expectedCount: number,
	activeFingerprint: string,
	activeDimension: number,
): void {
	if (batch.fingerprint !== activeFingerprint)
		fail(
			"VECTOR_VALIDATION_FAILED",
			`fingerprint mismatch: "${batch.fingerprint}" !== "${activeFingerprint}"`,
		);
	if (!Number.isInteger(activeDimension) || activeDimension <= 0 || batch.dimension !== activeDimension)
		fail("VECTOR_VALIDATION_FAILED", `dimension mismatch: ${batch.dimension} !== ${activeDimension}`);
	if (batch.vectors.length !== expectedCount)
		fail("VECTOR_VALIDATION_FAILED", `vector count mismatch: ${batch.vectors.length} !== ${expectedCount}`);
	for (let i = 0; i < batch.vectors.length; i += 1) {
		const vec = batch.vectors[i];
		if (!(vec instanceof Float32Array) || vec.length !== activeDimension)
			fail("VECTOR_VALIDATION_FAILED", `vector[${i}] length ${vec?.length ?? 0} !== ${activeDimension}`);
		for (let d = 0; d < vec.length; d += 1) {
			if (!Number.isFinite(vec[d])) fail("VECTOR_VALIDATION_FAILED", `vector[${i}][${d}] is non-finite`);
		}
	}
}

function verifySourcesAndBuildEntry(dir: string, proposal: SleepMergeProposal) {
	if (!proposal.primaryFile || proposal.secondaryFiles.length === 0)
		fail("SOURCE_MISSING", "merge proposal requires a primary file and >= 1 secondary file");
	const sourceFiles = [proposal.primaryFile, ...proposal.secondaryFiles];
	const seen = new Set<string>();
	for (const file of sourceFiles) {
		if (seen.has(file)) fail("BASELINE_MISMATCH", `duplicate or colliding source memory: ${file}`);
		seen.add(file);
	}
	const allEntries = new Map(listMemoryDir(dir).map((entry) => [entry.file, entry]));
	const snapshots = new Map<string, string>([...allEntries].map(([file, entry]) => [file, entry.text]));
	const loadedSources: MemoryFile[] = [];
	for (const file of sourceFiles) {
		const entry = allEntries.get(file);
		const raw = readMemoryText(dir, file);
		if (!entry || raw === undefined) fail("SOURCE_MISSING", `source memory not found: ${file}`);
		const expectedHash = proposal.baselineHashes[file];
		if (!expectedHash || contentHash(raw) !== expectedHash)
			fail("BASELINE_MISMATCH", `source memory ${file} changed or missing baseline hash`);
		snapshots.set(file, raw);
		loadedSources.push(entry);
	}
	const chronology = mergeChronologyMany([...loadedSources, proposal.mergedEntry]);
	return {
		sourceFiles,
		snapshots,
		canonicalMerged: { ...proposal.mergedEntry, ...chronology } as MemoryEntry,
	};
}

function assertBaselinesUnchanged(
	dir: string,
	files: readonly string[],
	snapshots: ReadonlyMap<string, string>,
): void {
	for (const file of files) {
		const raw = readMemoryText(dir, file);
		const expected = snapshots.get(file);
		if (raw === undefined || expected === undefined || contentHash(raw) !== contentHash(expected))
			fail("BASELINE_MISMATCH", `source memory ${file} changed concurrently during merge`);
	}
}

function readHistorySnapshot(dir: string): string | null {
	const path = join(dir, HISTORY_FILE);
	return existsSync(path) ? readFileSync(path, "utf8") : null;
}

async function rollbackTransaction(
	ctx: RollbackContext,
	touchedFiles: readonly string[],
	vectorFiles: readonly string[],
	error: unknown,
	fallbackCode: SleepMergeErrorCode,
): Promise<never> {
	const warnings: string[] = [];
	const unique = [...new Set(touchedFiles)];
	for (let i = unique.length - 1; i >= 0; i -= 1) {
		const file = unique[i];
		try {
			restoreMemoryText(ctx.dir, file, ctx.snapshots.get(file) ?? null);
		} catch (err) {
			warnings.push(`file ${file}: ${errMessage(err)}`);
		}
	}
	try {
		const historyPath = join(ctx.dir, HISTORY_FILE);
		if (ctx.historySnapshot === null) rmSync(historyPath, { force: true });
		else atomicWrite(historyPath, ctx.historySnapshot);
	} catch (err) {
		warnings.push(`history: ${errMessage(err)}`);
	}
	if (ctx.writer?.rollbackVectors && vectorFiles.length > 0) {
		try {
			await ctx.writer.rollbackVectors(vectorFiles);
		} catch (err) {
			warnings.push(`vectors: ${errMessage(err)}`);
		}
	}
	const base =
		error instanceof SleepMergeError ? error : new SleepMergeError(fallbackCode, errMessage(error));
	if (warnings.length === 0) throw base;
	throw new SleepMergeError(base.code, `${base.message} (rollback warnings: ${warnings.join("; ")})`);
}

async function writeVectorsChecked(
	writer: MergeVectorWriter,
	batch: EmbeddingBatchResult,
	writtenFiles: readonly string[],
): Promise<void> {
	const records: MergedVectorRecord[] = writtenFiles.map((file, idx) => ({
		file,
		vector: batch.vectors[idx],
		fingerprint: batch.fingerprint,
		dimension: batch.dimension,
	}));
	let res: { readonly written: number };
	try {
		res = await writer.writeVectors(records);
	} catch (err) {
		throw new SleepMergeError("INDEX_WRITE_FAILED", errMessage(err));
	}
	if (res.written !== records.length)
		fail(
			"COUNT_MISMATCH",
			`vector index write count mismatch: wrote ${res.written}, expected ${records.length}`,
		);
}

async function writeMergedAndIndex(
	store: ReturnType<typeof openMemoryLayer>,
	input: ApplyMergeProposalInput,
	canonicalMerged: MemoryEntry,
	vectorBatch: EmbeddingBatchResult | undefined,
	rb: RollbackContext,
): Promise<{ writtenFiles: string[]; revisionIds: number[]; vectorWritten: boolean }> {
	const writtenFiles: string[] = [];
	const revisionIds: number[] = [];
	let vectorWriteAttempted = false;
	try {
		const saved = input.writeMergedEntry
			? input.writeMergedEntry(canonicalMerged, input.proposal.primaryFile)
			: store.save(USER_AUTHOR, { file: input.proposal.primaryFile, ...canonicalMerged });
		writtenFiles.push(saved.file);
		revisionIds.push(saved.revisionId);
		if (saved.file !== input.proposal.primaryFile && rb.snapshots.has(saved.file))
			fail("WRITE_FAILED", `merged entry target collides with existing memory: ${saved.file}`);
		const readBack = store.read(saved.file);
		if (
			!readBack ||
			readBack.body.trim() !== canonicalMerged.body.trim() ||
			readBack.name !== canonicalMerged.name ||
			readBack.sentAt !== canonicalMerged.sentAt
		)
			fail("WRITE_FAILED", `merged entry read-back verification failed: ${saved.file}`);
		if (input.vectorWriter && vectorBatch) {
			vectorWriteAttempted = true;
			await writeVectorsChecked(input.vectorWriter, vectorBatch, writtenFiles);
		}
		return { writtenFiles, revisionIds, vectorWritten: vectorWriteAttempted };
	} catch (error) {
		return rollbackTransaction(
			rb,
			[input.proposal.primaryFile, ...writtenFiles],
			vectorWriteAttempted ? writtenFiles : [],
			error,
			"WRITE_FAILED",
		);
	}
}

/**
 * Apply a sleep-hygiene merge proposal atomically under PM-508 rules:
 * validate vectors -> write merged memory + vectors & verify counts -> archive sources last.
 */
export async function applyMergeProposalAtomic(
	input: ApplyMergeProposalInput,
): Promise<ApplyMergeProposalResult> {
	const store = openMemoryLayer(input.location);
	const { sourceFiles, snapshots, canonicalMerged } = verifySourcesAndBuildEntry(store.dir, input.proposal);

	// Step 1: Validate all new vectors BEFORE touching disk.
	let vectorBatch: EmbeddingBatchResult | undefined;
	if (input.vectorWriter) {
		try {
			vectorBatch = await input.vectorWriter.embedMergedEntries([canonicalMerged]);
		} catch (error) {
			fail("VECTOR_VALIDATION_FAILED", `failed to embed merged entries: ${errMessage(error)}`);
		}
		validateVectors(vectorBatch, 1, input.vectorWriter.activeFingerprint, input.vectorWriter.activeDimension);
	}

	// Re-check baselines after async embedding before mutating disk.
	assertBaselinesUnchanged(store.dir, sourceFiles, snapshots);
	const rb: RollbackContext = {
		dir: store.dir,
		snapshots,
		historySnapshot: readHistorySnapshot(store.dir),
		writer: input.vectorWriter,
	};

	// Step 2: Write merged memory + vector index, verifying counts; roll back on any failure.
	const { writtenFiles, revisionIds, vectorWritten } = await writeMergedAndIndex(
		store,
		input,
		canonicalMerged,
		vectorBatch,
		rb,
	);

	// Step 3: Archive/remove obsolete source files ONLY after Steps 1 & 2 succeeded 100%.
	const archivedFiles: string[] = [];
	try {
		for (const secondary of input.proposal.secondaryFiles) {
			assertBaselinesUnchanged(store.dir, [secondary], snapshots);
			const change = store.forget(USER_AUTHOR, secondary);
			if (!change) fail("ARCHIVE_FAILED", `failed to archive source memory: ${secondary}`);
			archivedFiles.push(secondary);
			revisionIds.push(change.revisionId);
		}
	} catch (error) {
		return rollbackTransaction(
			rb,
			[...archivedFiles, ...writtenFiles],
			vectorWritten ? writtenFiles : [],
			error,
			"ARCHIVE_FAILED",
		);
	}

	return {
		ok: true,
		proposalId: input.proposal.id,
		mergedFiles: writtenFiles,
		archivedFiles,
		revisionIds,
		...(canonicalMerged.sentAt ? { preservedSentAt: canonicalMerged.sentAt } : {}),
		vectorCount: vectorBatch?.vectors.length ?? 0,
	};
}
