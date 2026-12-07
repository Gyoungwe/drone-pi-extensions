import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { atomicReplace } from "./atomic-replace.js";
import type { TidyBatch } from "./kb-tidy-apply.js";
import { type CanvasRelinkResult, relinkCanvas } from "./kb-tidy-canvas-relink.js";
import type { TidyMove } from "./kb-tidy-catalog.js";
import { enrichFrontmatterGentle } from "./kb-tidy-classify.js";
import {
	type DataviewDqlRewrite,
	type DataviewManualReviewItem,
	rewriteDataviewBlocks,
} from "./kb-tidy-dataview.js";
import { vaultNotes } from "./kb-tidy-links.js";
import type { ModeBMigrationPlan } from "./kb-tidy-mode-b.js";
import { writeGeneratedIndexes } from "./kb-tidy-mode-b-indexes.js";
import { createRelinker } from "./kb-tidy-relink.js";
import type { TidyStore } from "./kb-tidy-store.js";
import { applyEdits, sha256 } from "./kb-tidy-text.js";

/**
 * macOS APFS/HFS+ case-only rename helper (`wiki/` -> `Wiki/`).
 * Performs a 2-step temporary rename when source and destination differ only in letter case.
 */
export async function renameCaseSafe(fromAbs: string, toAbs: string): Promise<void> {
	const src = resolve(fromAbs);
	const dst = resolve(toAbs);
	if (src === dst) return;
	if (src.toLowerCase() === dst.toLowerCase()) {
		const tmp = `${src}.__tmp__${randomUUID().slice(0, 8)}`;
		await rename(src, tmp);
		await rename(tmp, dst);
		return;
	}
	await mkdir(dirname(dst), { recursive: true });
	await rename(src, dst);
}

export interface ModeBApplyOptions {
	store?: TidyStore;
	project?: string | null;
	now?: () => number;
}

export interface ModeBMigrationResult {
	batchId: string;
	planId: string;
	targetVaultRoot: string;
	copiedMarkdown: number;
	copiedCanvas: number;
	copiedAttachments: number;
	generatedRuns: number;
	generatedIndexes: number;
	totalOutputBytes: number;
	canvasResults: CanvasRelinkResult[];
	dataviewSummary: {
		dqlBlocks: number;
		dataviewJsBlocks: number;
		dqlRewrites: DataviewDqlRewrite[];
		manualReviewItems: DataviewManualReviewItem[];
	};
	createdFiles: string[];
	errors: Array<{ path: string; error: string }>;
}

interface ModeBRollbackRecord {
	batchId: string;
	planId: string;
	targetVaultRoot: string;
	createdFiles: string[];
	createdAt: number;
	rolledBackAt?: number;
}

function assertSeparateTarget(sourceRoot: string, targetRoot: string): void {
	const src = resolve(sourceRoot);
	const dst = resolve(targetRoot);
	const rel = relative(src, dst);
	if (src === dst || (rel !== "" && !rel.startsWith("..") && rel !== "..")) {
		throw new Error("Mode B targetVaultRoot must be outside sourceVaultRoot (source is strictly read-only)");
	}
}

async function writeTargetFile(targetRoot: string, relPath: string, content: string): Promise<number> {
	const abs = join(targetRoot, relPath);
	await mkdir(dirname(abs), { recursive: true });
	await atomicReplace(abs, content);
	return Buffer.byteLength(content, "utf8");
}

async function existsInSource(sourceRoot: string, relPath: string): Promise<boolean> {
	try {
		await stat(join(sourceRoot, relPath));
		return true;
	} catch {
		return false;
	}
}

function extractCanvasFileCandidates(rawJson: string): string[] {
	try {
		const parsed = JSON.parse(rawJson) as { nodes?: Array<{ type?: unknown; file?: unknown }> };
		if (!Array.isArray(parsed.nodes)) return [];
		return parsed.nodes
			.filter((n) => n && n.type === "file" && typeof n.file === "string")
			.map((n) => (n.file as string).replaceAll("\\", "/").replace(/^(?:\.\/|\/)+/u, ""));
	} catch {
		return [];
	}
}

interface ApplyAccum {
	plan: ModeBMigrationPlan;
	pathMap: Map<string, string>;
	dirMap: Map<string, readonly string[]>;
	relinker: ReturnType<typeof createRelinker>;
	createdFiles: string[];
	canvasResults: CanvasRelinkResult[];
	dqlRewrites: DataviewDqlRewrite[];
	manualReviewItems: DataviewManualReviewItem[];
	errors: Array<{ path: string; error: string }>;
	dqlBlocks: number;
	dataviewJsBlocks: number;
	copiedMarkdown: number;
	copiedCanvas: number;
	copiedAttachments: number;
	totalOutputBytes: number;
}

async function applySingleItem(acc: ApplyAccum, item: ModeBMigrationPlan["items"][number]): Promise<void> {
	const srcAbs = join(acc.plan.sourceVaultRoot, item.sourceRelPath);
	const dstAbs = join(acc.plan.targetVaultRoot, item.targetRelPath);
	if (item.kind === "attachment") {
		await mkdir(dirname(dstAbs), { recursive: true });
		await copyFile(srcAbs, dstAbs);
		acc.totalOutputBytes += item.sizeBytes;
		acc.copiedAttachments++;
		acc.createdFiles.push(item.targetRelPath);
		return;
	}
	const raw = await readFile(srcAbs, "utf8");
	if (item.kind === "canvas") {
		const externalChecks = new Set<string>();
		for (const candidate of extractCanvasFileCandidates(raw)) {
			if (!acc.pathMap.has(candidate) && (await existsInSource(acc.plan.sourceVaultRoot, candidate)))
				externalChecks.add(candidate);
		}
		const relinked = relinkCanvas(item.sourceRelPath, raw, acc.pathMap, {
			sourceVaultRoot: acc.plan.sourceVaultRoot,
			isExternalFile: (rel) => externalChecks.has(rel),
		});
		acc.canvasResults.push(relinked);
		acc.totalOutputBytes += await writeTargetFile(
			acc.plan.targetVaultRoot,
			item.targetRelPath,
			relinked.text,
		);
		acc.copiedCanvas++;
		acc.createdFiles.push(item.targetRelPath);
		return;
	}
	let nextText = raw;
	const cls = item.classification;
	if (cls && !cls.isExcalidraw) {
		nextText = enrichFrontmatterGentle(nextText, {
			type: cls.type,
			noteClass: cls.noteClass,
			project: cls.project,
			status: cls.status,
			summary: cls.summary,
		});
	}
	const linkEdits = acc.relinker(item.sourceRelPath, nextText).edits;
	if (linkEdits.length > 0) nextText = applyEdits(nextText, linkEdits);
	const dv = rewriteDataviewBlocks(item.targetRelPath, nextText, acc.dirMap, acc.pathMap);
	acc.dqlBlocks += dv.dqlBlocks;
	acc.dataviewJsBlocks += dv.dataviewJsBlocks;
	acc.dqlRewrites.push(...dv.rewrites);
	acc.manualReviewItems.push(...dv.manualReviewItems);
	acc.totalOutputBytes += await writeTargetFile(acc.plan.targetVaultRoot, item.targetRelPath, dv.text);
	acc.copiedMarkdown++;
	acc.createdFiles.push(item.targetRelPath);
}

async function recordModeBBatch(
	store: TidyStore,
	batchId: string,
	plan: ModeBMigrationPlan,
	project: string | null,
	uniqueFiles: string[],
	createdAt: number,
): Promise<void> {
	const batch: TidyBatch = {
		id: batchId,
		kind: "text",
		planId: plan.planId,
		project,
		createdAt,
		items: uniqueFiles.map((file) => ({
			path: file,
			status: "applied",
			beforeHash: "",
			afterHash: sha256(file),
		})),
	};
	const record: ModeBRollbackRecord = {
		batchId,
		planId: plan.planId,
		targetVaultRoot: plan.targetVaultRoot,
		createdFiles: uniqueFiles,
		createdAt,
	};
	await store.write(`batches/${batchId}`, batch);
	await store.write(`mode-b/${batchId}`, record);
}

/**
 * Executes a Mode B copy-migration plan strictly read-only against `sourceVaultRoot`.
 * Writes all migrated notes, relinked canvases, whitelisted attachments, compute run indexes,
 * and managed navigation pages into `targetVaultRoot`, and records a rollbackable batch if `store` is given.
 */
export async function applyModeBMigration(
	plan: ModeBMigrationPlan,
	options: ModeBApplyOptions = {},
): Promise<ModeBMigrationResult> {
	assertSeparateTarget(plan.sourceVaultRoot, plan.targetVaultRoot);
	const now = options.now ?? Date.now;
	const batchId = randomUUID();
	const activeItems = plan.items.filter((item) => !item.excluded);
	const moves: TidyMove[] = activeItems
		.filter((item) => item.sourceRelPath !== item.targetRelPath)
		.map((item) => ({ from: item.sourceRelPath, to: item.targetRelPath, reason: "project-folder" }));

	const acc: ApplyAccum = {
		plan,
		pathMap: new Map(activeItems.map((item) => [item.sourceRelPath, item.targetRelPath])),
		dirMap: new Map(Object.entries(plan.dirMap)),
		relinker: createRelinker(vaultNotes(activeItems.map((item) => item.sourceRelPath)), moves),
		createdFiles: [],
		canvasResults: [],
		dqlRewrites: [],
		manualReviewItems: [],
		errors: [],
		dqlBlocks: 0,
		dataviewJsBlocks: 0,
		copiedMarkdown: 0,
		copiedCanvas: 0,
		copiedAttachments: 0,
		totalOutputBytes: 0,
	};

	await mkdir(plan.targetVaultRoot, { recursive: true });
	for (const item of activeItems) {
		try {
			await applySingleItem(acc, item);
		} catch (error) {
			acc.errors.push({ path: item.sourceRelPath, error: (error as Error).message });
		}
	}

	const generated = await writeGeneratedIndexes(plan, activeItems, acc.createdFiles);
	acc.totalOutputBytes += generated.bytes;
	const uniqueFiles = [...new Set(acc.createdFiles)];
	if (options.store)
		await recordModeBBatch(options.store, batchId, plan, options.project ?? null, uniqueFiles, now());

	return {
		batchId,
		planId: plan.planId,
		targetVaultRoot: plan.targetVaultRoot,
		copiedMarkdown: acc.copiedMarkdown,
		copiedCanvas: acc.copiedCanvas,
		copiedAttachments: acc.copiedAttachments,
		generatedRuns: generated.generatedRuns,
		generatedIndexes: generated.generatedIndexes,
		totalOutputBytes: acc.totalOutputBytes,
		canvasResults: acc.canvasResults,
		dataviewSummary: {
			dqlBlocks: acc.dqlBlocks,
			dataviewJsBlocks: acc.dataviewJsBlocks,
			dqlRewrites: acc.dqlRewrites,
			manualReviewItems: acc.manualReviewItems,
		},
		createdFiles: uniqueFiles,
		errors: acc.errors,
	};
}

/** Rolls back a Mode B copy-migration batch recorded in `TidyStore`, removing created target files. */
export async function rollbackModeBMigration(
	batchId: string,
	store: TidyStore,
	now: () => number = Date.now,
): Promise<{ batchId: string; removed: number; missing: number }> {
	const record = await store.read<ModeBRollbackRecord>(`mode-b/${batchId}`);
	if (!record) throw new Error(`Unknown Mode B migration batch: ${batchId}`);
	if (record.rolledBackAt) throw new Error(`Mode B batch already rolled back: ${batchId}`);

	let removed = 0;
	let missing = 0;
	for (const rel of record.createdFiles) {
		try {
			await rm(join(record.targetVaultRoot, rel), { force: false });
			removed++;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") missing++;
			else throw error;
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
