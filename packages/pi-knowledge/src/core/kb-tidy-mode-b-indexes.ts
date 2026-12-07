import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicReplace } from "./atomic-replace.js";
import type { ModeBMigrationItem, ModeBMigrationPlan } from "./kb-tidy-mode-b.js";
import {
	type ComputeRunEntry,
	type ExternalSourceEntry,
	formatExtSummary,
	HUMAN_REVIEW_HEADING,
	type IndexNoteItem,
	MANAGED_END,
	MANAGED_START,
	renderRunIndexNote,
} from "./kb-tidy-runs-index.js";

/**
 * Replaces or inserts the `<!-- pi-agent:managed:start/end -->` block while strictly preserving
 * everything outside it (especially `## Human review` below).
 */
export function renderManagedDocument(
	frontmatter: string,
	managedBody: string,
	existingText?: string,
): string {
	const managedBlock = `${MANAGED_START}\n${managedBody.trim()}\n${MANAGED_END}`;
	if (existingText) {
		const startIdx = existingText.indexOf(MANAGED_START);
		const endIdx = existingText.indexOf(MANAGED_END);
		if (startIdx >= 0 && endIdx > startIdx) {
			return existingText.slice(0, startIdx) + managedBlock + existingText.slice(endIdx + MANAGED_END.length);
		}
	}
	return `${frontmatter.trim()}\n\n${managedBlock}\n\n${HUMAN_REVIEW_HEADING}\n\n`;
}

const wikiLinkTarget = (targetPath: string) => targetPath.replace(/\.md$/iu, "");
const formatIndexLine = (item: IndexNoteItem) =>
	`- [[${wikiLinkTarget(item.targetPath)}|${item.title}]] · [${item.type}] · ${item.summary}`;

/** Renders `Projects/<slug>/README.md` with compute runs table + project notes index. */
export function renderProjectReadme(
	projectSlug: string,
	displayName: string,
	notes: readonly IndexNoteItem[],
	runs: readonly ComputeRunEntry[],
	existingText?: string,
): string {
	const fm = [
		"---",
		"schema: drone-note/1",
		"type: wiki",
		"class: knowledge",
		`project: ${projectSlug}`,
		"status: verified",
		`summary: ${JSON.stringify(`Project index for ${displayName}`)}`,
		"---",
	].join("\n");

	const sections: string[] = [`# ${displayName}`, ""];
	if (runs.length > 0) {
		sections.push("## Compute Runs (External Links)", "");
		sections.push("| Run / Version | Index | Files | Types | Modified | Source |");
		sections.push("| --- | --- | ---: | --- | --- | --- |");
		for (const run of runs) {
			const range =
				run.oldestMtimeIso && run.newestMtimeIso
					? `${run.oldestMtimeIso.slice(0, 10)}..${run.newestMtimeIso.slice(0, 10)}`
					: "-";
			sections.push(
				`| \`${run.runId}\` | [[${wikiLinkTarget(run.targetNotePath)}\\|${run.runId}]] | ${run.totalFiles} | ${formatExtSummary(run.extensionCounts) || "-"} | ${range} | [dir](${run.sourceFileUrl}) |`,
			);
		}
		sections.push("");
	}

	sections.push("## Project Notes", "");
	if (notes.length === 0) sections.push("- _(no notes migrated yet)_");
	else for (const item of notes) sections.push(formatIndexLine(item));

	return renderManagedDocument(fm, sections.join("\n"), existingText);
}

/** Renders `Indexes/External-Sources.md` registering external tool/script directories. */
export function renderExternalSourcesIndex(
	sources: readonly ExternalSourceEntry[],
	existingText?: string,
): string {
	const fm = [
		"---",
		"schema: drone-note/1",
		"type: wiki",
		"class: knowledge",
		"project: shared",
		"status: verified",
		'summary: "External tool and script directories kept outside the knowledge Vault"',
		"---",
	].join("\n");

	const lines = [
		"# External Sources",
		"",
		"| Directory | Reason | Entries | External Link |",
		"| --- | --- | ---: | --- |",
	];
	for (const src of sources) {
		lines.push(
			`| \`${src.sourceRelPath}\` | ${src.reason} | ${src.entryCount} | [open](${src.sourceFileUrl}) |`,
		);
	}
	if (sources.length === 0) lines.push("| _(none)_ | - | 0 | - |");
	return renderManagedDocument(fm, lines.join("\n"), existingText);
}

/** Renders a category index page under `Indexes/`. */
export function renderCategoryIndexNote(
	title: string,
	summary: string,
	items: readonly IndexNoteItem[],
	existingText?: string,
): string {
	const fm = [
		"---",
		"schema: drone-note/1",
		"type: wiki",
		"class: knowledge",
		"project: shared",
		"status: verified",
		`summary: ${JSON.stringify(summary)}`,
		"---",
	].join("\n");
	const lines = [`# ${title}`, ""];
	if (items.length === 0) lines.push("- _(empty)_");
	else for (const item of items) lines.push(formatIndexLine(item));
	return renderManagedDocument(fm, lines.join("\n"), existingText);
}

/** Renders top-level `Home.md` navigation map. */
export function renderHomeNote(
	counts: Record<string, number>,
	projects: ReadonlyArray<{ slug: string; displayName: string; noteCount: number; runCount: number }>,
	existingText?: string,
): string {
	const fm = [
		"---",
		"schema: drone-note/1",
		"type: wiki",
		"class: knowledge",
		"project: shared",
		"status: verified",
		'summary: "Vault Home navigation and unified taxonomy overview"',
		"---",
	].join("\n");
	const libCount =
		(counts.paper ?? 0) + (counts.method ?? 0) + (counts.software ?? 0) + (counts.dataset ?? 0);
	const lines = [
		"# Home",
		"",
		"## Navigation Indexes",
		"",
		`- [[Indexes/Wiki|Wiki & Concepts]] · [wiki] · ${counts.wiki ?? 0} notes`,
		`- [[Indexes/Library|Library (Papers, Methods, Tools, Datasets)]] · [wiki] · ${libCount} notes`,
		`- [[Indexes/Projects|Projects & Compute Runs]] · [wiki] · ${projects.length} projects`,
		"- [[Indexes/External-Sources|External Sources]] · [wiki] · External tool/script directories",
		"",
		"## Projects",
		"",
	];
	if (projects.length === 0) lines.push("- _(no projects)_");
	else {
		for (const proj of projects) {
			lines.push(
				`- [[Projects/${proj.slug}/README|${proj.displayName}]] · [project] · ${proj.noteCount} notes, ${proj.runCount} compute runs`,
			);
		}
	}
	return renderManagedDocument(fm, lines.join("\n"), existingText);
}

function buildIndexItems(items: readonly ModeBMigrationItem[]): IndexNoteItem[] {
	return items
		.filter((item) => !item.excluded && item.kind === "markdown" && item.classification)
		.map((item) => {
			const title = (item.targetRelPath.split("/").at(-1) ?? item.targetRelPath).replace(/\.md$/iu, "");
			return {
				targetPath: item.targetRelPath,
				title,
				type: item.classification?.type ?? "wiki",
				summary: item.classification?.summary ?? title,
			};
		})
		.sort((a, b) => a.targetPath.localeCompare(b.targetPath));
}

async function writeTargetFile(targetRoot: string, relPath: string, content: string): Promise<number> {
	const abs = join(targetRoot, relPath);
	await mkdir(dirname(abs), { recursive: true });
	await atomicReplace(abs, content);
	return Buffer.byteLength(content, "utf8");
}

async function writeProjectReadmes(
	plan: ModeBMigrationPlan,
	indexItems: readonly IndexNoteItem[],
	write: (rel: string, content: string) => Promise<void>,
) {
	const projectSlugs = new Set<string>([
		...Object.values(plan.projectSlugs),
		...plan.computeRuns.map((run) => run.projectSlug),
	]);
	const summaries: Array<{ slug: string; displayName: string; noteCount: number; runCount: number }> = [];
	for (const slug of [...projectSlugs].sort()) {
		const projNotes = indexItems.filter((item) => item.targetPath.startsWith(`Projects/${slug}/`));
		const projRuns = plan.computeRuns.filter((run) => run.projectSlug === slug);
		if (projNotes.length === 0 && projRuns.length === 0) continue;
		const displayName = plan.projectDisplayNames[slug] ?? slug;
		await write(`Projects/${slug}/README.md`, renderProjectReadme(slug, displayName, projNotes, projRuns));
		summaries.push({ slug, displayName, noteCount: projNotes.length, runCount: projRuns.length });
	}
	return summaries;
}

/** Writes all generated Run indexes, Project READMEs, Indexes/*, and Home.md into targetVaultRoot. */
export async function writeGeneratedIndexes(
	plan: ModeBMigrationPlan,
	activeItems: readonly ModeBMigrationItem[],
	createdFiles: string[],
): Promise<{ generatedRuns: number; generatedIndexes: number; bytes: number }> {
	let bytes = 0;
	const write = async (rel: string, content: string) => {
		bytes += await writeTargetFile(plan.targetVaultRoot, rel, content);
		createdFiles.push(rel);
	};
	for (const run of plan.computeRuns) await write(run.targetNotePath, renderRunIndexNote(run));

	const indexItems = buildIndexItems(activeItems);
	const projectSummaries = await writeProjectReadmes(plan, indexItems, write);

	await write("Indexes/External-Sources.md", renderExternalSourcesIndex(plan.externalSources));
	await write(
		"Indexes/Wiki.md",
		renderCategoryIndexNote(
			"Wiki & Concepts",
			"Evergreen concepts and overviews",
			indexItems.filter((i) => i.targetPath.startsWith("Wiki/")),
		),
	);
	await write(
		"Indexes/Library.md",
		renderCategoryIndexNote(
			"Library",
			"Papers, methods, tools, and datasets",
			indexItems.filter((i) => i.targetPath.startsWith("Library/")),
		),
	);
	await write(
		"Indexes/Projects.md",
		renderCategoryIndexNote(
			"Projects",
			"Research projects and compute run indexes",
			projectSummaries.map((p) => ({
				targetPath: `Projects/${p.slug}/README.md`,
				title: p.displayName,
				type: "project",
				summary: `${p.noteCount} notes, ${p.runCount} compute runs`,
			})),
		),
	);

	const counts: Record<string, number> = {};
	for (const item of indexItems) counts[item.type] = (counts[item.type] ?? 0) + 1;
	const existingHome = activeItems.find((item) => item.targetRelPath.toLowerCase() === "home.md");
	const existingHomeText = existingHome
		? await readFile(join(plan.targetVaultRoot, existingHome.targetRelPath), "utf8").catch(() => undefined)
		: undefined;
	await write("Home.md", renderHomeNote(counts, projectSummaries, existingHomeText));
	return { generatedRuns: plan.computeRuns.length, generatedIndexes: projectSummaries.length + 5, bytes };
}
