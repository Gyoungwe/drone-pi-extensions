import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import type { AiClassifyCandidate, AiClassifySuggestion, ModeBClassification } from "./kb-tidy-classify.js";
import {
	assertSafeRelativePath,
	assertSafeSlugValue,
	canonicalizeNearestExisting,
	resolveContainedSourcePath,
	validateModeBPaths,
} from "./kb-tidy-mode-b-paths.js";
import { dedupeTargetPath, type ModeBScanContext, scanModeBDirectory } from "./kb-tidy-mode-b-scan.js";
import { type ComputeRunEntry, type ExternalSourceEntry, isHiddenOrSystemDir } from "./kb-tidy-runs-index.js";
import { allocateProjectSlugs } from "./kb-tidy-slug.js";

export const MODE_B_SCHEMA = "knowledge-mode-b/1";
export const DEFAULT_MAX_NON_MD_PER_DIR = 200;
export const DEFAULT_MAX_TABLE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_PDF_BYTES = 50 * 1024 * 1024;

export type ModeBItemKind = "markdown" | "canvas" | "attachment";

export interface ModeBMigrationItem {
	sourceRelPath: string;
	targetRelPath: string;
	kind: ModeBItemKind;
	sizeBytes: number;
	classification?: ModeBClassification;
	excluded?: boolean;
}

export interface ModeBPlanOptions {
	sourceVaultRoot: string;
	targetVaultRoot: string;
	/** Optional subset of top-level or relative directories for batch trial runs. */
	subDirs?: readonly string[];
	/** Custom project raw-name -> slug overrides from preview UI. */
	slugOverrides?: Readonly<Record<string, string>>;
	/** Threshold of non-markdown files in a directory before treating it as high-density compute. */
	maxNonMdPerDir?: number;
	/** Max size in bytes for whitelisted .csv/.tsv summary tables (default 5 MiB). */
	maxTableBytes?: number;
	/** Max size in bytes for whitelisted .pdf files (default 50 MiB). */
	maxPdfBytes?: number;
}

export interface ModeBMigrationPlan {
	schema: typeof MODE_B_SCHEMA;
	planId: string;
	sourceVaultRoot: string;
	targetVaultRoot: string;
	createdAt: number;
	projectSlugs: Record<string, string>;
	projectDisplayNames: Record<string, string>;
	items: ModeBMigrationItem[];
	dirMap: Record<string, string[]>;
	computeRuns: ComputeRunEntry[];
	externalSources: ExternalSourceEntry[];
	aiClassifyCandidates: AiClassifyCandidate[];
	skippedSummary: {
		computeDirs: number;
		externalToolDirs: number;
		nonWhitelistedFiles: number;
		oversizedTables: number;
		oversizedPdfs: number;
	};
}

async function discoverProjects(
	sourceRootReal: string,
	slugOverrides?: Readonly<Record<string, string>>,
): Promise<{ slugs: Map<string, string>; displayNames: Map<string, string> }> {
	const rawNames: string[] = [];
	for (const container of ["10-Projects", "Projects"]) {
		const dirReal = await resolveContainedSourcePath(sourceRootReal, container, { expectDir: true });
		if (!dirReal) continue;
		const entries = await readdir(dirReal, { withFileTypes: true }).catch(() => [] as Dirent[]);
		for (const entry of entries) {
			if (entry.isDirectory() && !isHiddenOrSystemDir(entry.name)) rawNames.push(entry.name);
		}
	}
	const slugs = allocateProjectSlugs(rawNames, slugOverrides);
	const displayNames = new Map<string, string>();
	for (const [raw, slug] of slugs) displayNames.set(slug, raw);
	return { slugs, displayNames };
}

function buildDirMap(items: readonly ModeBMigrationItem[]): Record<string, string[]> {
	const map = new Map<string, Set<string>>();
	const add = (fromDir: string, toDir: string) => {
		if (!fromDir || !toDir) return;
		const set = map.get(fromDir) ?? new Set<string>();
		set.add(toDir);
		map.set(fromDir, set);
	};
	for (const item of items) {
		if (item.excluded || item.kind !== "markdown") continue;
		const fromParts = item.sourceRelPath.split("/").slice(0, -1);
		const toDir = item.targetRelPath.split("/").slice(0, -1).join("/");
		for (let i = 1; i <= fromParts.length; i++) add(fromParts.slice(0, i).join("/"), toDir);
	}
	return Object.fromEntries([...map.entries()].map(([k, v]) => [k, [...v].sort()]));
}

function computePlanId(
	sourceRoot: string,
	targetRoot: string,
	items: readonly ModeBMigrationItem[],
	computeRuns: readonly ComputeRunEntry[],
): string {
	return sha256Hex(
		JSON.stringify([
			MODE_B_SCHEMA,
			sourceRoot,
			targetRoot,
			items.map((item) => [item.sourceRelPath, item.targetRelPath, item.excluded ?? false]),
			computeRuns.map((run) => [run.sourceRelPath, run.targetNotePath]),
		]),
	);
}

/**
 * Strictly read-only planner for Mode B heterogeneous Obsidian vault copy-migration.
 * Scans `sourceVaultRoot` (or optional `subDirs` subset) without mutating any byte on disk.
 */
export async function planModeBMigration(options: ModeBPlanOptions): Promise<ModeBMigrationPlan> {
	const { source: sourceRoot, target: targetRoot } = validateModeBPaths(
		options.sourceVaultRoot,
		options.targetVaultRoot,
	);
	const sourceRootReal = canonicalizeNearestExisting(sourceRoot);
	const cleanRoots =
		options.subDirs && options.subDirs.length > 0
			? options.subDirs.map((sub, i) => assertSafeRelativePath(sub, `subDirs[${i}]`, { allowEmpty: true }))
			: [""];
	const { slugs, displayNames } = await discoverProjects(sourceRootReal, options.slugOverrides);

	const ctx: ModeBScanContext = {
		sourceRoot,
		sourceRootReal,
		visitedDirs: new Set<string>(),
		maxNonMdPerDir: options.maxNonMdPerDir ?? DEFAULT_MAX_NON_MD_PER_DIR,
		maxTableBytes: options.maxTableBytes ?? DEFAULT_MAX_TABLE_BYTES,
		maxPdfBytes: options.maxPdfBytes ?? DEFAULT_MAX_PDF_BYTES,
		projectSlugs: slugs,
		projectDisplayNames: displayNames,
		items: [],
		computeRuns: [],
		externalSources: [],
		aiCandidates: [],
		usedTargets: new Set<string>(),
		skipped: {
			computeDirs: 0,
			externalToolDirs: 0,
			nonWhitelistedFiles: 0,
			oversizedTables: 0,
			oversizedPdfs: 0,
		},
	};

	for (const cleaned of cleanRoots) await scanModeBDirectory(ctx, cleaned);

	const dirMap = buildDirMap(ctx.items);
	const planId = computePlanId(sourceRoot, targetRoot, ctx.items, ctx.computeRuns);

	return {
		schema: MODE_B_SCHEMA,
		planId,
		sourceVaultRoot: sourceRoot,
		targetVaultRoot: targetRoot,
		createdAt: Date.now(),
		projectSlugs: Object.fromEntries(ctx.projectSlugs),
		projectDisplayNames: Object.fromEntries(ctx.projectDisplayNames),
		items: ctx.items,
		dirMap,
		computeRuns: ctx.computeRuns,
		externalSources: ctx.externalSources,
		aiClassifyCandidates: ctx.aiCandidates,
		skippedSummary: ctx.skipped,
	};
}

/** Merges optional AI batch classification suggestions into an existing dry-run plan before apply. */
export function applyAiSuggestionsToPlan(
	plan: ModeBMigrationPlan,
	suggestions: readonly AiClassifySuggestion[],
): ModeBMigrationPlan {
	const validated = new Map<
		string,
		{ suggestion: AiClassifySuggestion; cleanDir: string; project?: string }
	>();
	for (const [i, item] of suggestions.entries()) {
		const path = assertSafeRelativePath(item.path, `aiSuggestions[${i}].path`);
		const cleanDir = assertSafeRelativePath(item.targetDir, `aiSuggestions[${i}].targetDir`, {
			allowEmpty: true,
		});
		const project =
			item.project !== undefined
				? assertSafeSlugValue(item.project, `aiSuggestions[${i}].project`)
				: undefined;
		validated.set(path, { suggestion: item, cleanDir, ...(project !== undefined ? { project } : {}) });
	}

	const used = new Set<string>(plan.computeRuns.map((run) => run.targetNotePath.toLowerCase()));
	for (const item of plan.items) {
		const willRemap =
			validated.has(item.sourceRelPath) && item.kind === "markdown" && Boolean(item.classification);
		if (!willRemap) used.add(item.targetRelPath.toLowerCase());
	}

	const nextItems = plan.items.map((item) => {
		const entry = validated.get(item.sourceRelPath);
		if (!entry || item.kind !== "markdown" || !item.classification) return item;
		const { suggestion, cleanDir, project } = entry;
		const fileName = item.sourceRelPath.split("/").at(-1) ?? item.sourceRelPath;
		const targetRelPath = dedupeTargetPath(used, cleanDir ? `${cleanDir}/${fileName}` : fileName);
		return {
			...item,
			targetRelPath,
			classification: {
				...item.classification,
				type: suggestion.type,
				project: project ?? item.classification.project,
				targetDir: cleanDir,
				summary: suggestion.summary ?? item.classification.summary,
				source: "rule" as const,
			},
		};
	});
	return {
		...plan,
		planId: computePlanId(plan.sourceVaultRoot, plan.targetVaultRoot, nextItems, plan.computeRuns),
		items: nextItems,
		dirMap: buildDirMap(nextItems),
	};
}
