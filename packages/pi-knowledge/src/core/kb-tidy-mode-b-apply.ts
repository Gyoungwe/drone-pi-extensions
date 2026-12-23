import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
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
import {
	assertContainedTargetPath,
	canonicalizeNearestExisting,
	resolveContainedSourcePath,
	validateModeBPaths,
} from "./kb-tidy-mode-b-paths.js";
import { recordModeBBatch, renameCaseSafe, rollbackModeBMigration } from "./kb-tidy-mode-b-rollback.js";
import { createRelinker } from "./kb-tidy-relink.js";
import type { TidyStore } from "./kb-tidy-store.js";
import { applyEdits } from "./kb-tidy-text.js";

export { renameCaseSafe, rollbackModeBMigration };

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

async function writeTargetFile(targetRootReal: string, relPath: string, content: string): Promise<number> {
	const abs = await assertContainedTargetPath(targetRootReal, relPath);
	await mkdir(dirname(abs), { recursive: true });
	await writeFileAtomic(abs, content);
	return Buffer.byteLength(content, "utf8");
}

async function existsInSource(sourceRootReal: string, relPath: string): Promise<boolean> {
	try {
		return (await resolveContainedSourcePath(sourceRootReal, relPath)) !== null;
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
	sourceRootReal: string;
	targetRootReal: string;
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
	const srcAbs = await resolveContainedSourcePath(acc.sourceRootReal, item.sourceRelPath, {
		expectFile: true,
	});
	if (!srcAbs) {
		throw new Error(`Refusing to read symlink or out-of-vault source path: ${item.sourceRelPath}`);
	}
	const dstAbs = await assertContainedTargetPath(acc.targetRootReal, item.targetRelPath);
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
			if (!acc.pathMap.has(candidate) && (await existsInSource(acc.sourceRootReal, candidate)))
				externalChecks.add(candidate);
		}
		const relinked = relinkCanvas(item.sourceRelPath, raw, acc.pathMap, {
			sourceVaultRoot: acc.plan.sourceVaultRoot,
			isExternalFile: (rel) => externalChecks.has(rel),
		});
		acc.canvasResults.push(relinked);
		acc.totalOutputBytes += await writeTargetFile(acc.targetRootReal, item.targetRelPath, relinked.text);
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
	if (!cls?.isExcalidraw) {
		const dv = rewriteDataviewBlocks(item.targetRelPath, nextText, acc.dirMap, acc.pathMap);
		acc.dqlBlocks += dv.dqlBlocks;
		acc.dataviewJsBlocks += dv.dataviewJsBlocks;
		acc.dqlRewrites.push(...dv.rewrites);
		acc.manualReviewItems.push(...dv.manualReviewItems);
		nextText = dv.text;
	}
	acc.totalOutputBytes += await writeTargetFile(acc.targetRootReal, item.targetRelPath, nextText);
	acc.copiedMarkdown++;
	acc.createdFiles.push(item.targetRelPath);
}

function createApplyAccum(
	plan: ModeBMigrationPlan,
	sourceRootReal: string,
	targetRootReal: string,
	activeItems: readonly ModeBMigrationPlan["items"][number][],
): ApplyAccum {
	const moves: TidyMove[] = activeItems
		.filter((item) => item.sourceRelPath !== item.targetRelPath)
		.map((item) => ({ from: item.sourceRelPath, to: item.targetRelPath, reason: "project-folder" }));
	return {
		plan,
		sourceRootReal,
		targetRootReal,
		pathMap: new Map(activeItems.map((i) => [i.sourceRelPath, i.targetRelPath])),
		dirMap: new Map(Object.entries(plan.dirMap)),
		relinker: createRelinker(vaultNotes(activeItems.map((i) => i.sourceRelPath)), moves),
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
}

function buildApplyResult(
	batchId: string,
	plan: ModeBMigrationPlan,
	acc: ApplyAccum,
	generated: { generatedRuns: number; generatedIndexes: number },
	uniqueFiles: string[],
): ModeBMigrationResult {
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

/**
 * Executes a Mode B copy-migration plan strictly read-only against `sourceVaultRoot`.
 * Writes all migrated notes, relinked canvases, whitelisted attachments, compute run indexes,
 * and managed navigation pages into `targetVaultRoot`, and records a rollbackable batch if `store` is given.
 */
export async function applyModeBMigration(
	plan: ModeBMigrationPlan,
	options: ModeBApplyOptions = {},
): Promise<ModeBMigrationResult> {
	const { source: sourceRoot, target: targetRoot } = validateModeBPaths(
		plan.sourceVaultRoot,
		plan.targetVaultRoot,
	);
	const normalizedPlan: ModeBMigrationPlan = {
		...plan,
		sourceVaultRoot: sourceRoot,
		targetVaultRoot: targetRoot,
	};
	const batchId = randomUUID();
	const activeItems = normalizedPlan.items.filter((item) => !item.excluded);
	await mkdir(targetRoot, { recursive: true });
	const acc = createApplyAccum(
		normalizedPlan,
		canonicalizeNearestExisting(sourceRoot),
		await realpath(targetRoot),
		activeItems,
	);
	for (const item of activeItems) {
		try {
			await applySingleItem(acc, item);
		} catch (error) {
			acc.errors.push({ path: item.sourceRelPath, error: (error as Error).message });
		}
	}
	const generated = await writeGeneratedIndexes(
		normalizedPlan,
		activeItems,
		acc.createdFiles,
		acc.targetRootReal,
	);
	acc.totalOutputBytes += generated.bytes;
	const uniqueFiles = [...new Set(acc.createdFiles)];
	if (options.store) {
		await recordModeBBatch(
			options.store,
			batchId,
			normalizedPlan,
			options.project ?? null,
			uniqueFiles,
			(options.now ?? Date.now)(),
		);
	}
	return buildApplyResult(batchId, normalizedPlan, acc, generated, uniqueFiles);
}
