import type { Dirent } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import {
	type AiClassifyCandidate,
	buildAiClassifyCandidate,
	classifyNoteForModeB,
} from "./kb-tidy-classify.js";
import type { ModeBMigrationItem, ModeBMigrationPlan } from "./kb-tidy-mode-b.js";
import { resolveContainedSourcePath } from "./kb-tidy-mode-b-paths.js";
import {
	type ComputeRunEntry,
	type ExternalSourceEntry,
	isComputeExtension,
	isExternalToolDir,
	isHiddenOrSystemDir,
	isRunBatchDirName,
	toFileUrl,
} from "./kb-tidy-runs-index.js";
import { slugifyProjectName } from "./kb-tidy-slug.js";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".svg", ".gif", ".webp"]);
const TABLE_EXTS = new Set([".csv", ".tsv"]);
const KEY_RESULT_EXTS = new Set([".pdf", ".png", ".svg", ".csv", ".tsv", ".md", ".html"]);

export interface ModeBScanContext {
	sourceRoot: string;
	sourceRootReal: string;
	visitedDirs: Set<string>;
	maxNonMdPerDir: number;
	maxTableBytes: number;
	maxPdfBytes: number;
	projectSlugs: Map<string, string>;
	projectDisplayNames: Map<string, string>;
	items: ModeBMigrationItem[];
	computeRuns: ComputeRunEntry[];
	externalSources: ExternalSourceEntry[];
	aiCandidates: AiClassifyCandidate[];
	usedTargets: Set<string>;
	skipped: ModeBMigrationPlan["skippedSummary"];
}

const joinRel = (base: string, name: string) => (base ? `${base}/${name}` : name);

export function dedupeTargetPath(used: Set<string>, desired: string): string {
	const lower = desired.toLowerCase();
	if (!used.has(lower)) {
		used.add(lower);
		return desired;
	}
	const dot = desired.lastIndexOf(".");
	const stem = dot > desired.lastIndexOf("/") ? desired.slice(0, dot) : desired;
	const ext = dot > desired.lastIndexOf("/") ? desired.slice(dot) : "";
	let n = 2;
	while (used.has(`${stem}-${n}${ext}`.toLowerCase())) n++;
	const unique = `${stem}-${n}${ext}`;
	used.add(unique.toLowerCase());
	return unique;
}

function projectContextOf(
	relDir: string,
	projectSlugs: ReadonlyMap<string, string>,
): { slug: string; displayName: string; depthInProject: number } | null {
	const parts = relDir.split("/").filter(Boolean);
	if (parts.length < 2) return null;
	const top = (parts[0] ?? "").toLowerCase();
	if (top !== "10-projects" && top !== "projects") return null;
	const rawProj = parts[1] ?? "";
	const slug = projectSlugs.get(rawProj) ?? slugifyProjectName(rawProj) ?? "misc";
	return { slug, displayName: rawProj, depthInProject: parts.length - 2 };
}

async function summarizeComputeDir(absDir: string, maxSampledEntries = 2000) {
	const extensionCounts: Record<string, number> = {};
	const keyResults: string[] = [];
	let totalFiles = 0;
	let oldestMs = Number.POSITIVE_INFINITY;
	let newestMs = 0;
	const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: absDir, rel: "", depth: 0 }];

	while (queue.length > 0 && totalFiles < maxSampledEntries) {
		const current = queue.shift();
		if (!current) break;
		const entries = await readdir(current.abs, { withFileTypes: true }).catch(() => [] as Dirent[]);
		for (const entry of entries) {
			if (isHiddenOrSystemDir(entry.name) || entry.isSymbolicLink()) continue;
			const nextRel = joinRel(current.rel, entry.name);
			if (entry.isDirectory()) {
				if (current.depth < 2 && queue.length < 64)
					queue.push({ abs: join(current.abs, entry.name), rel: nextRel, depth: current.depth + 1 });
				continue;
			}
			if (!entry.isFile()) continue;
			totalFiles++;
			const ext = extname(entry.name).toLowerCase() || "(no-ext)";
			extensionCounts[ext] = (extensionCounts[ext] ?? 0) + 1;
			if (keyResults.length < 8 && KEY_RESULT_EXTS.has(ext)) keyResults.push(nextRel);
			if (totalFiles <= 80) {
				const info = await lstat(join(current.abs, entry.name)).catch(() => null);
				if (info && !info.isSymbolicLink()) {
					if (info.mtimeMs < oldestMs) oldestMs = info.mtimeMs;
					if (info.mtimeMs > newestMs) newestMs = info.mtimeMs;
				}
			}
			if (totalFiles >= maxSampledEntries) break;
		}
	}

	return {
		totalFiles,
		extensionCounts,
		keyResults,
		oldestMtimeIso: Number.isFinite(oldestMs) ? new Date(oldestMs).toISOString() : null,
		newestMtimeIso: newestMs > 0 ? new Date(newestMs).toISOString() : null,
	};
}

async function recordComputeRun(
	ctx: ModeBScanContext,
	relDir: string,
	reason: ComputeRunEntry["reason"],
	proj: { slug: string; displayName: string },
): Promise<void> {
	const realDir = await resolveContainedSourcePath(ctx.sourceRootReal, relDir, { expectDir: true });
	if (!realDir) return;
	const absDir = join(ctx.sourceRoot, relDir);
	const summary = await summarizeComputeDir(realDir);
	const parts = relDir.split("/");
	const runId = parts.slice(2).join("/") || parts.at(-1) || "run";
	const runSlug = slugifyProjectName(runId.replaceAll("/", "-")) || "run";
	const targetNotePath = dedupeTargetPath(ctx.usedTargets, `Projects/${proj.slug}/Runs/${runSlug}.md`);
	ctx.computeRuns.push({
		projectSlug: proj.slug,
		projectDisplayName: proj.displayName,
		runId,
		runSlug,
		sourceRelPath: relDir,
		sourceAbsPath: absDir,
		sourceFileUrl: toFileUrl(absDir),
		reason,
		...summary,
		targetNotePath,
	});
	ctx.skipped.computeDirs++;
}

function targetForAttachment(
	relPath: string,
	proj: { slug: string; displayName: string } | null,
	ctx: ModeBScanContext,
): string {
	const name = relPath.split("/").at(-1) ?? relPath;
	const baseDir = proj ? `Projects/${proj.slug}/Assets` : "Attachments";
	return dedupeTargetPath(ctx.usedTargets, `${baseDir}/${name}`);
}

async function handleMarkdownFile(
	ctx: ModeBScanContext,
	relPath: string,
	absPath: string,
	sizeBytes: number,
): Promise<void> {
	const text = await readFile(absPath, "utf8").catch(() => null);
	if (text === null) return;
	const classification = classifyNoteForModeB(relPath, text, ctx.projectSlugs);
	const fileName = relPath.split("/").at(-1) ?? relPath;
	const desired = classification.targetDir ? `${classification.targetDir}/${fileName}` : fileName;
	ctx.items.push({
		sourceRelPath: relPath,
		targetRelPath: dedupeTargetPath(ctx.usedTargets, desired),
		kind: "markdown",
		sizeBytes,
		classification,
	});
	if (classification.source === "fallback-inbox")
		ctx.aiCandidates.push(buildAiClassifyCandidate(relPath, text));
}

function handleWhitelistedAsset(
	ctx: ModeBScanContext,
	relPath: string,
	ext: string,
	sizeBytes: number,
	proj: { slug: string; displayName: string } | null,
): boolean {
	if (IMAGE_EXTS.has(ext)) {
		ctx.items.push({
			sourceRelPath: relPath,
			targetRelPath: targetForAttachment(relPath, proj, ctx),
			kind: "attachment",
			sizeBytes,
		});
		return true;
	}
	if (TABLE_EXTS.has(ext)) {
		if (sizeBytes > ctx.maxTableBytes) ctx.skipped.oversizedTables++;
		else {
			ctx.items.push({
				sourceRelPath: relPath,
				targetRelPath: targetForAttachment(relPath, proj, ctx),
				kind: "attachment",
				sizeBytes,
			});
		}
		return true;
	}
	if (ext === ".pdf") {
		if (sizeBytes > ctx.maxPdfBytes) ctx.skipped.oversizedPdfs++;
		else {
			ctx.items.push({
				sourceRelPath: relPath,
				targetRelPath: targetForAttachment(relPath, proj, ctx),
				kind: "attachment",
				sizeBytes,
			});
		}
		return true;
	}
	return false;
}

async function handleFile(
	ctx: ModeBScanContext,
	relPath: string,
	proj: { slug: string; displayName: string } | null,
): Promise<void> {
	const ext = extname(relPath).toLowerCase();
	if (isComputeExtension(relPath)) {
		ctx.skipped.nonWhitelistedFiles++;
		return;
	}
	const safeAbs = await resolveContainedSourcePath(ctx.sourceRootReal, relPath, { expectFile: true });
	if (!safeAbs) return;
	const info = await lstat(safeAbs).catch(() => null);
	if (!info || info.isSymbolicLink() || !info.isFile()) return;

	if (ext === ".md") {
		await handleMarkdownFile(ctx, relPath, safeAbs, info.size);
		return;
	}
	if (ext === ".canvas") {
		const fileName = relPath.split("/").at(-1) ?? relPath;
		const dir = proj ? `Projects/${proj.slug}` : "Wiki";
		ctx.items.push({
			sourceRelPath: relPath,
			targetRelPath: dedupeTargetPath(ctx.usedTargets, `${dir}/${fileName}`),
			kind: "canvas",
			sizeBytes: info.size,
		});
		return;
	}
	if (!handleWhitelistedAsset(ctx, relPath, ext, info.size, proj)) ctx.skipped.nonWhitelistedFiles++;
}

async function tryRecordComputeSubtree(
	ctx: ModeBScanContext,
	relDir: string,
	files: readonly Dirent[],
	dirs: readonly Dirent[],
	proj: { slug: string; displayName: string; depthInProject: number } | null,
): Promise<boolean> {
	const nonMdFiles = files.filter((entry) => extname(entry.name).toLowerCase() !== ".md");
	const bioinfoFiles = files.filter((entry) => isComputeExtension(entry.name));
	const dirName = relDir.split("/").at(-1) ?? "";
	const isProjectRoot = proj !== null && proj.depthInProject === 0;
	const highDensity = nonMdFiles.length > ctx.maxNonMdPerDir;
	const highDirFanout = !isProjectRoot && dirs.length > 50;
	const bioinfoHeavy =
		!isProjectRoot &&
		(bioinfoFiles.length >= 3 ||
			(isRunBatchDirName(dirName) && (bioinfoFiles.length >= 1 || dirName.toLowerCase() === "zenodo_data")));

	if (
		!(highDensity || highDirFanout || bioinfoHeavy) ||
		(isProjectRoot && files.length !== nonMdFiles.length)
	) {
		return false;
	}
	const batchSubdirs = highDirFanout ? [] : dirs.filter((entry) => isRunBatchDirName(entry.name));
	const runProj = proj ?? { slug: "external-compute", displayName: relDir.split("/")[0] ?? "Compute" };
	if (batchSubdirs.length > 0 && batchSubdirs.length <= 30) {
		for (const sub of batchSubdirs) {
			await recordComputeRun(ctx, joinRel(relDir, sub.name), "batch-subdir", runProj);
		}
	} else {
		await recordComputeRun(
			ctx,
			relDir,
			highDensity || highDirFanout ? "high-density" : "bioinfo-ext",
			runProj,
		);
	}
	return true;
}

/** Recursively scans a vault subtree strictly read-only, skipping symlinks, compute, and external tool dirs. */
export async function scanModeBDirectory(ctx: ModeBScanContext, relDir: string): Promise<void> {
	const realDir = await resolveContainedSourcePath(ctx.sourceRootReal, relDir, { expectDir: true });
	if (!realDir || ctx.visitedDirs.has(realDir)) return;
	ctx.visitedDirs.add(realDir);

	const entries = await readdir(realDir, { withFileTypes: true }).catch(() => [] as Dirent[]);
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

	const proj = projectContextOf(relDir, ctx.projectSlugs);
	const files = entries.filter(
		(entry) => !entry.isSymbolicLink() && entry.isFile() && !isHiddenOrSystemDir(entry.name),
	);
	const dirs = entries.filter(
		(entry) => !entry.isSymbolicLink() && entry.isDirectory() && !isHiddenOrSystemDir(entry.name),
	);

	if (relDir && (await tryRecordComputeSubtree(ctx, relDir, files, dirs, proj))) return;
	for (const file of files) await handleFile(ctx, joinRel(relDir, file.name), proj);

	for (const dir of dirs) {
		const childRel = joinRel(relDir, dir.name);
		if (isExternalToolDir(dir.name)) {
			const childReal = await resolveContainedSourcePath(ctx.sourceRootReal, childRel, { expectDir: true });
			if (!childReal) continue;
			const childEntries = await readdir(childReal).catch(() => [] as string[]);
			ctx.externalSources.push({
				name: dir.name,
				sourceRelPath: childRel,
				sourceAbsPath: join(ctx.sourceRoot, childRel),
				sourceFileUrl: toFileUrl(join(ctx.sourceRoot, childRel)),
				reason: "external-tool-dir",
				entryCount: childEntries.length,
			});
			ctx.skipped.externalToolDirs++;
			continue;
		}
		await scanModeBDirectory(ctx, childRel);
	}
}
