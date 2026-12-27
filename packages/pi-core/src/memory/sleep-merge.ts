/**
 * PM-508: Atomic merge-proposal applicator with zero partial-success data loss.
 * Strict order: (1) symlink/baseline checks + validate ALL vectors against active fingerprint/dimension (0 writes),
 * (2) write merged memory + verify read-back + write vectors + verify count + verify target unchanged,
 * (3) archive source memories (including primaryFile when writing to a new target); surgical rollback on failure.
 */

import { mergeChronologyMany } from "./chronology.js";
import {
	contentHash,
	isEntryFile,
	listMemoryDir,
	type MemoryEntry,
	type MemoryFile,
	readMemoryText,
} from "./entries.js";
import { assertSafeMemoryFile } from "./files.js";
import type { MemoryLocation } from "./locations.js";
import { withMemoryDirLock } from "./lock.js";
import { readRevisions } from "./revisions.js";
import type { EmbeddingBatchResult, SleepMergeProposal } from "./sleep-hygiene.js";
import {
	assertBaselinesUnchanged,
	listEntryFilesSafe,
	type RollbackContext,
	rollbackMergeTransaction,
	snapshotMemoryDirSafe,
} from "./sleep-merge-rollback.js";
import { openMemoryLayer, SLEEP_HYGIENE_AUTHOR } from "./store.js";

export type SleepMergeErrorCode =
	| "SOURCE_MISSING"
	| "BASELINE_MISMATCH"
	| "LOCKED_SOURCE"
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
	/** Shared undo group id persisted into Layer 2 `.archive.jsonl` and merged entry frontmatter. */
	readonly undoGroupId?: string;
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
	readonly archiveIds: readonly string[];
	readonly revisionIds: readonly number[];
	readonly undoGroupId?: string;
	readonly preservedSentAt?: string;
	readonly vectorCount: number;
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isLockError = (err: unknown) => /is locked by the user/i.test(errMessage(err));
const makeError = (code: SleepMergeErrorCode, message: string) => new SleepMergeError(code, message);
function fail(code: SleepMergeErrorCode, message: string): never {
	throw new SleepMergeError(code, message);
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
		if (!isEntryFile(file)) fail("SOURCE_MISSING", `invalid source memory filename: ${file}`);
		if (seen.has(file)) fail("BASELINE_MISMATCH", `duplicate or colliding source memory: ${file}`);
		seen.add(file);
	}
	const { snapshots, preTxFiles, beforeMaxRevisionId } = snapshotMemoryDirSafe(dir);
	const allEntries = new Map(listMemoryDir(dir).map((entry) => [entry.file, entry]));
	const loadedSources: MemoryFile[] = [];
	for (const file of sourceFiles) {
		const entry = allEntries.get(file);
		const raw = snapshots.get(file);
		if (!entry || raw === undefined) fail("SOURCE_MISSING", `source memory not found: ${file}`);
		if (entry.locked === true) fail("LOCKED_SOURCE", `source memory ${file} is locked by the user`);
		const expectedHash = proposal.baselineHashes[file];
		if (!expectedHash || contentHash(raw) !== expectedHash)
			fail("BASELINE_MISMATCH", `source memory ${file} changed or missing baseline hash`);
		loadedSources.push(entry);
	}
	// Derive chronology strictly from verified sources; strip any untrusted proposal chronology fields.
	const {
		sentAt: _s,
		eventOrDueDate: _e,
		completedAt: _c,
		savedAt: _sv,
		expiresAt: _ex,
		...cleanMerged
	} = proposal.mergedEntry;
	const canonicalMerged: MemoryEntry = { ...cleanMerged, ...mergeChronologyMany(loadedSources) };
	return { sourceFiles, snapshots, preTxFiles, beforeMaxRevisionId, canonicalMerged };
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

function writeMergedLocked(
	store: ReturnType<typeof openMemoryLayer>,
	input: ApplyMergeProposalInput,
	canonicalMerged: MemoryEntry,
	rb: RollbackContext,
): { readonly file: string; readonly revisionId: number } {
	return withMemoryDirLock(store.dir, () => {
		const beforeWriteFiles = listEntryFilesSafe(store.dir);
		const beforeWriteRevId = readRevisions(store.dir).at(-1)?.id ?? 0;
		let result: { readonly file: string; readonly revisionId: number } | undefined;
		try {
			result = input.writeMergedEntry
				? input.writeMergedEntry(canonicalMerged, input.proposal.primaryFile)
				: store.save(SLEEP_HYGIENE_AUTHOR, {
						file: input.proposal.primaryFile,
						...canonicalMerged,
						origin: canonicalMerged.origin ?? "sleep_tidy",
						...(input.undoGroupId ? { undoGroupId: input.undoGroupId } : {}),
						...(canonicalMerged.completedAt ? { completionConfirmed: true } : {}),
					});
			if (!isEntryFile(result.file)) fail("WRITE_FAILED", `invalid merged target filename: ${result.file}`);
			assertSafeMemoryFile(store.dir, result.file);
			if (result.file !== input.proposal.primaryFile && beforeWriteFiles.has(result.file))
				fail("WRITE_FAILED", `merged entry target collides with existing memory: ${result.file}`);
			return result;
		} finally {
			for (const f of listEntryFilesSafe(store.dir)) {
				if (!beforeWriteFiles.has(f)) rb.txCreatedFiles.add(f);
			}
			for (const row of readRevisions(store.dir)) {
				if (
					row.id > beforeWriteRevId &&
					(rb.txCreatedFiles.has(row.file) ||
						row.file === input.proposal.primaryFile ||
						row.file === result?.file)
				) {
					rb.txRevisionIds.add(row.id);
				}
			}
		}
	});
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
		const saved = writeMergedLocked(store, input, canonicalMerged, rb);
		writtenFiles.push(saved.file);
		revisionIds.push(saved.revisionId);
		rb.txRevisionIds.add(saved.revisionId);
		const readBack = store.read(saved.file);
		const writtenRaw = readMemoryText(store.dir, saved.file);
		if (
			!readBack ||
			writtenRaw === undefined ||
			readBack.body.trim() !== canonicalMerged.body.trim() ||
			readBack.name !== canonicalMerged.name ||
			readBack.sentAt !== canonicalMerged.sentAt ||
			readBack.completedAt !== canonicalMerged.completedAt ||
			readBack.expiresAt !== canonicalMerged.expiresAt
		)
			fail("WRITE_FAILED", `merged entry read-back verification failed: ${saved.file}`);
		rb.writtenHashes.set(saved.file, contentHash(writtenRaw));
		if (input.vectorWriter && vectorBatch) {
			vectorWriteAttempted = true;
			await writeVectorsChecked(input.vectorWriter, vectorBatch, writtenFiles);
			const afterRaw = readMemoryText(store.dir, saved.file);
			if (afterRaw === undefined || contentHash(afterRaw) !== rb.writtenHashes.get(saved.file))
				fail("BASELINE_MISMATCH", `merged target ${saved.file} changed concurrently during vector write`);
		}
		return { writtenFiles, revisionIds, vectorWritten: vectorWriteAttempted };
	} catch (error) {
		return rollbackMergeTransaction(
			rb,
			[input.proposal.primaryFile, ...writtenFiles],
			vectorWriteAttempted ? writtenFiles : [],
			error,
			isLockError(error) ? "LOCKED_SOURCE" : "WRITE_FAILED",
			makeError,
		);
	}
}

async function archiveMergedSources(
	store: ReturnType<typeof openMemoryLayer>,
	toArchive: readonly string[],
	writtenFiles: readonly string[],
	snapshots: ReadonlyMap<string, string>,
	revisionIds: number[],
	vectorWritten: boolean,
	rb: RollbackContext,
	undoGroupId?: string,
): Promise<{ readonly archivedFiles: string[]; readonly archiveIds: string[] }> {
	const archivedFiles: string[] = [];
	const archiveIds: string[] = [];
	try {
		for (const source of toArchive) {
			assertBaselinesUnchanged(store.dir, [source], snapshots, makeError);
			const change = store.forget(SLEEP_HYGIENE_AUTHOR, source, {
				reason: "consolidated",
				replacedBy: writtenFiles[0],
				...(undoGroupId ? { undoGroupId } : {}),
			});
			if (!change) fail("ARCHIVE_FAILED", `failed to archive source memory: ${source}`);
			archivedFiles.push(source);
			if (change.archiveId) archiveIds.push(change.archiveId);
			revisionIds.push(change.revisionId);
			rb.txRevisionIds.add(change.revisionId);
		}
		return { archivedFiles, archiveIds };
	} catch (error) {
		return rollbackMergeTransaction(
			rb,
			[...archivedFiles, ...writtenFiles],
			vectorWritten ? writtenFiles : [],
			error,
			isLockError(error) ? "LOCKED_SOURCE" : "ARCHIVE_FAILED",
			makeError,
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
	const { sourceFiles, snapshots, preTxFiles, beforeMaxRevisionId, canonicalMerged } =
		verifySourcesAndBuildEntry(store.dir, input.proposal);

	let vectorBatch: EmbeddingBatchResult | undefined;
	if (input.vectorWriter) {
		try {
			vectorBatch = await input.vectorWriter.embedMergedEntries([canonicalMerged]);
		} catch (error) {
			fail("VECTOR_VALIDATION_FAILED", `failed to embed merged entries: ${errMessage(error)}`);
		}
		validateVectors(vectorBatch, 1, input.vectorWriter.activeFingerprint, input.vectorWriter.activeDimension);
	}

	assertBaselinesUnchanged(store.dir, sourceFiles, snapshots, makeError);
	const rb: RollbackContext = {
		dir: store.dir,
		snapshots,
		preTxFiles,
		beforeMaxRevisionId,
		writtenHashes: new Map(),
		txCreatedFiles: new Set(),
		txRevisionIds: new Set(),
		writer: input.vectorWriter,
	};

	const { writtenFiles, revisionIds, vectorWritten } = await writeMergedAndIndex(
		store,
		input,
		canonicalMerged,
		vectorBatch,
		rb,
	);
	const toArchive = writtenFiles.includes(input.proposal.primaryFile)
		? input.proposal.secondaryFiles
		: [input.proposal.primaryFile, ...input.proposal.secondaryFiles];
	const { archivedFiles, archiveIds } = await archiveMergedSources(
		store,
		toArchive,
		writtenFiles,
		snapshots,
		revisionIds,
		vectorWritten,
		rb,
		input.undoGroupId,
	);

	return {
		ok: true,
		proposalId: input.proposal.id,
		mergedFiles: writtenFiles,
		archivedFiles,
		archiveIds,
		revisionIds,
		...(input.undoGroupId ? { undoGroupId: input.undoGroupId } : {}),
		...(canonicalMerged.sentAt ? { preservedSentAt: canonicalMerged.sentAt } : {}),
		vectorCount: vectorBatch?.vectors.length ?? 0,
	};
}
