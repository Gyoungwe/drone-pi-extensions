/**
 * PM-508: Atomic merge-proposal applicator with zero partial-success data loss.
 * Strict execution order:
 *   1. Validate all source baselines + chronology iron law + compute & validate ALL new vectors
 *      against active `fingerprint` and `dimension` (ZERO disk writes if validation fails).
 *   2. Write all new merged memories (with read-back count & content verification) AND write
 *      vector index (with written-count verification). Roll back completely on any error.
 *   3. ONLY after Steps 1 & 2 succeed 100%, archive/remove obsolete source memories.
 *      If archiving fails midway, restore archived sources and roll back Step 2 writes.
 */

import { mergeChronologyMany } from "./chronology.js";
import { contentHash, listMemoryDir, type MemoryEntry, type MemoryFile, readMemoryText } from "./entries.js";
import { restoreMemoryText } from "./files.js";
import type { MemoryLocation } from "./locations.js";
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

function validateVectors(
	batch: EmbeddingBatchResult,
	expectedCount: number,
	activeFingerprint: string,
	activeDimension: number,
): void {
	if (batch.fingerprint !== activeFingerprint) {
		throw new SleepMergeError(
			"VECTOR_VALIDATION_FAILED",
			`embedding fingerprint mismatch: got "${batch.fingerprint}", expected "${activeFingerprint}"`,
		);
	}
	if (!Number.isInteger(activeDimension) || activeDimension <= 0 || batch.dimension !== activeDimension) {
		throw new SleepMergeError(
			"VECTOR_VALIDATION_FAILED",
			`embedding dimension mismatch: got ${batch.dimension}, expected ${activeDimension}`,
		);
	}
	if (batch.vectors.length !== expectedCount) {
		throw new SleepMergeError(
			"VECTOR_VALIDATION_FAILED",
			`embedding vector count mismatch: got ${batch.vectors.length}, expected ${expectedCount}`,
		);
	}
	for (let i = 0; i < batch.vectors.length; i += 1) {
		const vec = batch.vectors[i];
		if (!(vec instanceof Float32Array) || vec.length !== activeDimension) {
			throw new SleepMergeError(
				"VECTOR_VALIDATION_FAILED",
				`vector[${i}] length ${vec?.length ?? 0} does not match active dimension ${activeDimension}`,
			);
		}
		for (let d = 0; d < vec.length; d += 1) {
			if (!Number.isFinite(vec[d])) {
				throw new SleepMergeError("VECTOR_VALIDATION_FAILED", `vector[${i}][${d}] is non-finite`);
			}
		}
	}
}

function verifySourcesAndBuildEntry(dir: string, proposal: SleepMergeProposal) {
	const sourceFiles = [proposal.primaryFile, ...proposal.secondaryFiles];
	const allEntries = new Map(listMemoryDir(dir).map((entry) => [entry.file, entry]));
	const snapshots = new Map<string, string>();
	const loadedSources: MemoryFile[] = [];

	for (const file of sourceFiles) {
		const entry = allEntries.get(file);
		const raw = readMemoryText(dir, file);
		if (!entry || raw === undefined) {
			throw new SleepMergeError("SOURCE_MISSING", `source memory not found: ${file}`);
		}
		const expectedHash = proposal.baselineHashes[file];
		if (expectedHash && contentHash(raw) !== expectedHash) {
			throw new SleepMergeError(
				"BASELINE_MISMATCH",
				`source memory ${file} changed since merge proposal was generated`,
			);
		}
		snapshots.set(file, raw);
		loadedSources.push(entry);
	}
	const chronology = mergeChronologyMany([...loadedSources, proposal.mergedEntry]);
	return { snapshots, canonicalMerged: { ...proposal.mergedEntry, ...chronology } as MemoryEntry };
}

function rollbackFiles(
	dir: string,
	touchedFiles: readonly string[],
	snapshots: ReadonlyMap<string, string>,
): void {
	for (let i = touchedFiles.length - 1; i >= 0; i -= 1) {
		const file = touchedFiles[i];
		try {
			restoreMemoryText(dir, file, snapshots.get(file) ?? null);
		} catch {
			// Continue restoring remaining files so every source is recovered.
		}
	}
}

async function rollbackVectorIndex(writer: MergeVectorWriter | undefined, files: readonly string[]) {
	if (!writer?.rollbackVectors || files.length === 0) return;
	try {
		await writer.rollbackVectors(files);
	} catch {
		// Best-effort vector index rollback after memory restoration.
	}
}

async function writeMergedAndIndex(
	store: ReturnType<typeof openMemoryLayer>,
	input: ApplyMergeProposalInput,
	canonicalMerged: MemoryEntry,
	vectorBatch: EmbeddingBatchResult | undefined,
	snapshots: ReadonlyMap<string, string>,
): Promise<{ writtenFiles: string[]; revisionIds: number[]; vectorWritten: boolean }> {
	const writtenFiles: string[] = [];
	const revisionIds: number[] = [];
	let vectorWritten = false;
	try {
		const saved = input.writeMergedEntry
			? input.writeMergedEntry(canonicalMerged, input.proposal.primaryFile)
			: store.save(USER_AUTHOR, { file: input.proposal.primaryFile, ...canonicalMerged });
		writtenFiles.push(saved.file);
		revisionIds.push(saved.revisionId);
		const readBack = store.read(saved.file);
		if (!readBack || readBack.body.trim() !== canonicalMerged.body.trim()) {
			throw new SleepMergeError("WRITE_FAILED", `merged entry read-back verification failed: ${saved.file}`);
		}
		if (input.vectorWriter && vectorBatch) {
			const records: MergedVectorRecord[] = writtenFiles.map((file, idx) => ({
				file,
				vector: vectorBatch.vectors[idx],
				fingerprint: vectorBatch.fingerprint,
				dimension: vectorBatch.dimension,
			}));
			const res = await input.vectorWriter.writeVectors(records);
			vectorWritten = true;
			if (res.written !== records.length) {
				throw new SleepMergeError(
					"COUNT_MISMATCH",
					`vector index write count mismatch: wrote ${res.written}, expected ${records.length}`,
				);
			}
		}
		return { writtenFiles, revisionIds, vectorWritten };
	} catch (error) {
		rollbackFiles(store.dir, writtenFiles, snapshots);
		if (vectorWritten) await rollbackVectorIndex(input.vectorWriter, writtenFiles);
		if (error instanceof SleepMergeError) throw error;
		throw new SleepMergeError("WRITE_FAILED", error instanceof Error ? error.message : String(error));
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
	const { snapshots, canonicalMerged } = verifySourcesAndBuildEntry(store.dir, input.proposal);

	// Step 1: Validate all new vectors BEFORE touching disk.
	let vectorBatch: EmbeddingBatchResult | undefined;
	if (input.vectorWriter) {
		try {
			vectorBatch = await input.vectorWriter.embedMergedEntries([canonicalMerged]);
		} catch (error) {
			throw new SleepMergeError(
				"VECTOR_VALIDATION_FAILED",
				`failed to embed merged entries: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		validateVectors(vectorBatch, 1, input.vectorWriter.activeFingerprint, input.vectorWriter.activeDimension);
	}

	// Step 2: Write merged memory + vector index, verifying counts; roll back on any failure.
	const { writtenFiles, revisionIds, vectorWritten } = await writeMergedAndIndex(
		store,
		input,
		canonicalMerged,
		vectorBatch,
		snapshots,
	);

	// Step 3: Archive/remove obsolete source files ONLY after Steps 1 & 2 succeeded 100%.
	const archivedFiles: string[] = [];
	try {
		for (const secondary of input.proposal.secondaryFiles) {
			if (writtenFiles.includes(secondary)) continue;
			const change = store.forget(USER_AUTHOR, secondary);
			if (!change)
				throw new SleepMergeError("ARCHIVE_FAILED", `failed to archive source memory: ${secondary}`);
			archivedFiles.push(secondary);
			revisionIds.push(change.revisionId);
		}
	} catch (error) {
		rollbackFiles(store.dir, [...archivedFiles, ...writtenFiles], snapshots);
		if (vectorWritten) await rollbackVectorIndex(input.vectorWriter, writtenFiles);
		if (error instanceof SleepMergeError) throw error;
		throw new SleepMergeError("ARCHIVE_FAILED", error instanceof Error ? error.message : String(error));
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
