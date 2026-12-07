import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const MANAGED_START = "<!-- pi-agent:managed:start -->";
export const MANAGED_END = "<!-- pi-agent:managed:end -->";
export const HUMAN_REVIEW_HEADING = "## Human review";

/** High-density bioinformatics & compute intermediate suffixes never copied into the Vault. */
export const BIOINFO_COMPUTE_EXTENSIONS: ReadonlySet<string> = new Set([
	".fa",
	".fasta",
	".fna",
	".faa",
	".fq",
	".fastq",
	".bam",
	".sam",
	".cram",
	".vcf",
	".bcf",
	".nwk",
	".newick",
	".ctl",
	".out",
	".mafft",
	".pal2nal",
	".tree",
	".trees",
	".treefile",
	".log",
	".gz",
	".bz2",
	".xz",
	".aln",
	".phy",
	".phylip",
	".paml",
	".nhx",
	".bed",
	".gff",
	".gff3",
	".gtf",
	".fai",
	".bai",
	".tbi",
	".rds",
	".rdata",
	".h5",
	".h5ad",
	".parquet",
	".pkl",
	".npy",
	".npz",
	".iqtree",
	".ckp",
	".bionj",
	".mldist",
	".nex",
	".nexus",
]);

/** External tool, agent, template, or system directories never copied into the knowledge Vault. */
const EXTERNAL_TOOL_DIR_NAMES: ReadonlySet<string> = new Set([
	"claude-obsidian",
	"agent client",
	"scripts",
	"node_modules",
	"zttemplates",
	"_templates",
	"templates",
	"__pycache__",
	"venv",
	".venv",
	"dist",
	"build",
	"coverage",
]);

const RUN_BATCH_PATTERN =
	/^(?:run[_-]?\d+.*|v\d+(?:\.\d+)*.*|step\d+(?:\.\d+)?[_-].*|batch[_-]?\d+.*|rerun.*|final_review.*|zenodo_data|20\d{2}[-_]?\d{2}[-_]?\d{2}.*)$/iu;

export function isHiddenOrSystemDir(name: string): boolean {
	return name.startsWith(".") || name === "__MACOSX";
}

export function isExternalToolDir(name: string): boolean {
	const lower = name.toLowerCase();
	return EXTERNAL_TOOL_DIR_NAMES.has(lower) || /^\.archive_/iu.test(name);
}

export function isComputeExtension(filename: string): boolean {
	const lower = filename.toLowerCase();
	if (lower.endsWith(".tsv.gz") || lower.endsWith(".csv.gz") || lower.endsWith(".tar.gz")) return true;
	const dot = lower.lastIndexOf(".");
	return dot >= 0 && BIOINFO_COMPUTE_EXTENSIONS.has(lower.slice(dot));
}

export function isRunBatchDirName(name: string): boolean {
	return RUN_BATCH_PATTERN.test(name.trim());
}

export interface ComputeRunEntry {
	projectSlug: string;
	projectDisplayName: string;
	runId: string;
	runSlug: string;
	sourceRelPath: string;
	sourceAbsPath: string;
	sourceFileUrl: string;
	reason: "high-density" | "bioinfo-ext" | "batch-subdir";
	totalFiles: number;
	extensionCounts: Record<string, number>;
	keyResults: string[];
	oldestMtimeIso: string | null;
	newestMtimeIso: string | null;
	targetNotePath: string;
}

export interface ExternalSourceEntry {
	name: string;
	sourceRelPath: string;
	sourceAbsPath: string;
	sourceFileUrl: string;
	reason: string;
	entryCount: number;
}

export interface IndexNoteItem {
	targetPath: string;
	title: string;
	type: string;
	summary: string;
}

export function toFileUrl(absPath: string): string {
	return pathToFileURL(resolve(absPath)).href.replaceAll("(", "%28").replaceAll(")", "%29");
}

export function formatExtSummary(counts: Record<string, number>): string {
	return Object.entries(counts)
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, 6)
		.map(([ext, n]) => `${ext}: ${n}`)
		.join(", ");
}

/** Renders `Projects/<slug>/Runs/<run-slug>.md` (`type: run`, `class: run-result`). */
export function renderRunIndexNote(run: ComputeRunEntry): string {
	const fm = [
		"---",
		"schema: drone-note/1",
		"type: run",
		"class: run-result",
		`project: ${run.projectSlug}`,
		"status: verified",
		`run_id: ${JSON.stringify(run.runId)}`,
		`source_path: ${JSON.stringify(run.sourceAbsPath)}`,
		`source_url: ${JSON.stringify(run.sourceFileUrl)}`,
		`summary: ${JSON.stringify(`External compute batch ${run.runId} (${run.totalFiles} files)`)}`,
		"---",
	].join("\n");

	const timeRange =
		run.oldestMtimeIso && run.newestMtimeIso
			? `${run.oldestMtimeIso.slice(0, 10)} .. ${run.newestMtimeIso.slice(0, 10)}`
			: "N/A";
	const keyList =
		run.keyResults.length > 0
			? run.keyResults.map((item) => `- \`${item}\``).join("\n")
			: "- _(none sampled)_";

	const body = [
		`# Run: ${run.runId}`,
		"",
		`- **Project**: \`${run.projectSlug}\` (${run.projectDisplayName})`,
		`- **Source Directory**: \`${run.sourceAbsPath}\``,
		`- **External Link**: [Open compute directory](${run.sourceFileUrl})`,
		`- **Skip Reason**: \`${run.reason}\``,
		`- **Sampled File Count**: ${run.totalFiles}`,
		`- **File Types**: ${formatExtSummary(run.extensionCounts) || "N/A"}`,
		`- **Modified Range**: ${timeRange}`,
		"",
		"## Key Results",
		"",
		keyList,
	].join("\n");

	return `${fm}\n\n${MANAGED_START}\n${body}\n${MANAGED_END}\n\n${HUMAN_REVIEW_HEADING}\n\n`;
}
