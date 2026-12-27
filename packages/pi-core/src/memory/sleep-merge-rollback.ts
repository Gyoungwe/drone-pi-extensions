/**
 * Symlink-safe pre-transaction snapshots and surgical rollback for PM-508 atomic merges.
 * - Refuses symlinked memory directories, entry files, MEMORY.md, and `.history.jsonl`.
 * - Tracks exact transaction revision IDs and filters ONLY this transaction's rows from
 *   `.history.jsonl` under `withMemoryDirLock` so concurrent revisions are never erased.
 * - Cleans up dirty new files created during the transaction and never clobbers concurrent edits.
 */

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { contentHash, isEntryFile, MEMORY_INDEX, parseMemory, readMemoryText } from "./entries.js";
import { assertSafeMemoryDir, assertSafeMemoryFile, atomicWrite, restoreMemoryText } from "./files.js";
import { withMemoryDirLock } from "./lock.js";
import { HISTORY_FILE, readRevisions } from "./revisions.js";
import type { MergeVectorWriter, SleepMergeError, SleepMergeErrorCode } from "./sleep-merge.js";

export interface RollbackContext {
	readonly dir: string;
	readonly snapshots: ReadonlyMap<string, string>;
	readonly preTxFiles: ReadonlySet<string>;
	readonly beforeMaxRevisionId: number;
	readonly writtenHashes: Map<string, string>;
	readonly txCreatedFiles: Set<string>;
	readonly txRevisionIds: Set<number>;
	readonly writer?: MergeVectorWriter;
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function listEntryFilesSafe(dir: string): Set<string> {
	assertSafeMemoryDir(dir);
	return new Set(existsSync(dir) ? readdirSync(dir).filter(isEntryFile) : []);
}

export function assertBaselinesUnchanged(
	dir: string,
	files: readonly string[],
	expectedTexts: ReadonlyMap<string, string>,
	makeError: (code: SleepMergeErrorCode, message: string) => SleepMergeError,
): void {
	for (const file of files) {
		assertSafeMemoryFile(dir, file);
		const raw = readMemoryText(dir, file);
		const expected = expectedTexts.get(file);
		if (raw === undefined || expected === undefined || contentHash(raw) !== contentHash(expected)) {
			throw makeError("BASELINE_MISMATCH", `source memory ${file} changed concurrently during merge`);
		}
	}
}

/** Snapshot every existing entry file in `dir` after validating directory, entries, index, and history are non-symlinks. */
export function snapshotMemoryDirSafe(dir: string): {
	readonly snapshots: Map<string, string>;
	readonly preTxFiles: Set<string>;
	readonly beforeMaxRevisionId: number;
} {
	assertSafeMemoryDir(dir);
	assertSafeMemoryFile(dir, HISTORY_FILE);
	assertSafeMemoryFile(dir, MEMORY_INDEX);
	const snapshots = new Map<string, string>();
	const preTxFiles = new Set<string>();
	if (existsSync(dir)) {
		for (const file of readdirSync(dir).filter(isEntryFile).sort()) {
			const target = assertSafeMemoryFile(dir, file);
			snapshots.set(file, readFileSync(target, "utf8"));
			preTxFiles.add(file);
		}
	}
	const beforeMaxRevisionId = readRevisions(dir).at(-1)?.id ?? 0;
	return { snapshots, preTxFiles, beforeMaxRevisionId };
}

function rollbackEntryFiles(
	ctx: RollbackContext,
	touchedFiles: readonly string[],
	rolledBackFiles: Set<string>,
	warnings: string[],
): void {
	// 1. Delete ONLY files explicitly created by THIS transaction (never scan-delete concurrent user files).
	for (const file of ctx.txCreatedFiles) {
		try {
			const target = assertSafeMemoryFile(ctx.dir, file);
			const writtenHash = ctx.writtenHashes.get(file);
			if (existsSync(target) && writtenHash !== undefined) {
				const currHash = contentHash(readFileSync(target, "utf8"));
				if (currHash !== writtenHash) {
					warnings.push(`new file ${file}: skipped delete to preserve concurrent edit`);
					continue;
				}
			}
			restoreMemoryText(ctx.dir, file, null);
			rolledBackFiles.add(file);
		} catch (err) {
			warnings.push(`new file ${file}: ${errMessage(err)}`);
		}
	}
	// 2. Restore touched pre-existing files ONLY if not concurrently modified to an unrelated hash.
	const unique = [...new Set(touchedFiles)];
	for (let i = unique.length - 1; i >= 0; i -= 1) {
		const file = unique[i];
		if (ctx.txCreatedFiles.has(file) || !ctx.preTxFiles.has(file)) continue;
		try {
			const target = assertSafeMemoryFile(ctx.dir, file);
			const original = ctx.snapshots.get(file);
			if (original === undefined) continue;
			const current = existsSync(target) ? readFileSync(target, "utf8") : undefined;
			const writtenHash = ctx.writtenHashes.get(file);
			const origHash = contentHash(original);
			if (current !== undefined) {
				if (parseMemory(current)?.locked === true) {
					warnings.push(`file ${file}: skipped restore to preserve user lock`);
					continue;
				}
				const currHash = contentHash(current);
				if (currHash === origHash) continue;
				if (writtenHash !== undefined && currHash !== writtenHash) {
					warnings.push(`file ${file}: skipped restore to preserve concurrent edit`);
					continue;
				}
			}
			restoreMemoryText(ctx.dir, file, original);
			rolledBackFiles.add(file);
		} catch (err) {
			warnings.push(`file ${file}: ${errMessage(err)}`);
		}
	}
}

function rollbackHistorySurgical(
	ctx: RollbackContext,
	rolledBackFiles: ReadonlySet<string>,
	warnings: string[],
): void {
	try {
		withMemoryDirLock(ctx.dir, () => {
			const historyPath = assertSafeMemoryFile(ctx.dir, HISTORY_FILE);
			if (!existsSync(historyPath)) return;
			const currentRows = readRevisions(ctx.dir);
			const kept = currentRows.filter((row) => {
				if (ctx.txRevisionIds.has(row.id)) return false;
				if (row.id > ctx.beforeMaxRevisionId && rolledBackFiles.has(row.file)) return false;
				return true;
			});
			if (kept.length === currentRows.length) return;
			if (kept.length === 0) rmSync(historyPath, { force: true });
			else atomicWrite(historyPath, `${kept.map((row) => JSON.stringify(row)).join("\n")}\n`);
		});
	} catch (err) {
		warnings.push(`history: ${errMessage(err)}`);
	}
}

export async function rollbackMergeTransaction(
	ctx: RollbackContext,
	touchedFiles: readonly string[],
	vectorFiles: readonly string[],
	error: unknown,
	fallbackCode: SleepMergeErrorCode,
	makeError: (code: SleepMergeErrorCode, message: string) => SleepMergeError,
): Promise<never> {
	const warnings: string[] = [];
	const rolledBackFiles = new Set<string>();
	rollbackEntryFiles(ctx, touchedFiles, rolledBackFiles, warnings);
	rollbackHistorySurgical(ctx, rolledBackFiles, warnings);
	if (ctx.writer?.rollbackVectors && vectorFiles.length > 0) {
		try {
			await ctx.writer.rollbackVectors(vectorFiles);
		} catch (err) {
			warnings.push(`vectors: ${errMessage(err)}`);
		}
	}
	const base =
		error instanceof Error && error.name === "SleepMergeError"
			? (error as SleepMergeError)
			: makeError(fallbackCode, errMessage(error));
	if (warnings.length === 0) throw base;
	throw makeError(base.code, `${base.message} (rollback warnings: ${warnings.join("; ")})`);
}
