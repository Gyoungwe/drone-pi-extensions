import { randomUUID } from "node:crypto";
import { mkdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { TidyBatch } from "./kb-tidy-apply.js";
import type { ModeBMigrationPlan } from "./kb-tidy-mode-b.js";
import {
	assertAbsolutePath,
	assertContainedTargetPath,
	assertSafeIdentifier,
	assertSafeRelativePath,
} from "./kb-tidy-mode-b-paths.js";
import type { TidyStore } from "./kb-tidy-store.js";
import { sha256 } from "./kb-tidy-text.js";

export interface ModeBRollbackRecord {
	batchId: string;
	planId: string;
	targetVaultRoot: string;
	createdFiles: string[];
	createdAt: number;
	rolledBackAt?: number;
}

/**
 * macOS APFS/HFS+ case-only rename helper (`wiki/` -> `Wiki/`).
 * Performs a 2-step temporary rename with automatic rollback when the second rename fails.
 */
export async function renameCaseSafe(fromAbs: string, toAbs: string): Promise<void> {
	const src = resolve(fromAbs);
	const dst = resolve(toAbs);
	if (src === dst) return;
	if (src.toLowerCase() === dst.toLowerCase()) {
		const tmp = `${src}.__tmp__${randomUUID().slice(0, 8)}`;
		await rename(src, tmp);
		try {
			await rename(tmp, dst);
		} catch (error) {
			await rename(tmp, src).catch(() => undefined);
			throw error;
		}
		return;
	}
	await mkdir(dirname(dst), { recursive: true });
	await rename(src, dst);
}

/** Writes VaultHistoryTab-compatible batch + Mode B rollback manifest into `TidyStore`. */
export async function recordModeBBatch(
	store: TidyStore,
	batchId: string,
	plan: ModeBMigrationPlan,
	project: string | null,
	uniqueFiles: string[],
	createdAt: number,
): Promise<void> {
	const items = uniqueFiles.map((path) => ({
		path,
		status: "applied" as const,
		beforeHash: "",
		afterHash: sha256(path),
	}));
	await store.write(`batches/${batchId}`, {
		id: batchId,
		kind: "text",
		planId: plan.planId,
		project,
		createdAt,
		items,
	} satisfies TidyBatch);
	await store.write(`mode-b/${batchId}`, {
		batchId,
		planId: plan.planId,
		targetVaultRoot: plan.targetVaultRoot,
		createdFiles: uniqueFiles,
		createdAt,
	} satisfies ModeBRollbackRecord);
}

/** Rolls back a Mode B copy-migration batch recorded in `TidyStore`, safely removing only files inside `targetVaultRoot`. */
export async function rollbackModeBMigration(
	batchId: string,
	store: TidyStore,
	now: () => number = Date.now,
): Promise<{ batchId: string; removed: number; missing: number }> {
	assertSafeIdentifier(batchId, "batchId");
	const record = await store.read<ModeBRollbackRecord>(`mode-b/${batchId}`);
	if (!record) throw new Error(`Unknown Mode B migration batch: ${batchId}`);
	if (record.rolledBackAt) throw new Error(`Mode B batch already rolled back: ${batchId}`);

	const targetRoot = assertAbsolutePath(record.targetVaultRoot, "record.targetVaultRoot");
	const safeFiles = record.createdFiles.map((rel, i) =>
		assertSafeRelativePath(rel, `record.createdFiles[${i}]`),
	);
	const targetRootReal = await realpath(targetRoot).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});

	let removed = 0;
	let missing = 0;
	if (!targetRootReal) {
		missing = safeFiles.length;
	} else {
		for (const rel of safeFiles) {
			const abs = await assertContainedTargetPath(targetRootReal, rel, "rollbackPath");
			try {
				await rm(abs, { force: false });
				removed++;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") missing++;
				else throw error;
			}
		}
	}

	record.rolledBackAt = now();
	await store.write(`mode-b/${batchId}`, record);
	const batch = await store.read<TidyBatch>(`batches/${batchId}`);
	if (batch) {
		for (const item of batch.items) item.status = "undone";
		batch.undoneAt = record.rolledBackAt;
		await store.write(`batches/${batchId}`, batch);
	}
	return { batchId, removed, missing };
}
