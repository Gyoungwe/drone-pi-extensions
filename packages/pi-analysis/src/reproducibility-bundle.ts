import { createHash } from "node:crypto";

const FIGURE_EXT_RE = /\.(pdf|svg|png|tif|tiff|jpg|jpeg)$/iu;
const VECTOR_EXT_RE = /\.(pdf|svg)$/iu;
const SOURCE_DATA_RE = /(?:^|\/)source[_-]?data[^/]*\.(tsv|csv|xlsx)$/iu;

export interface FigureSourceDataAssessment {
	readonly hasFigures: boolean;
	readonly figurePaths: readonly string[];
	readonly vectorPaths: readonly string[];
	readonly rasterOnlyPaths: readonly string[];
	readonly sourceDataPaths: readonly string[];
	readonly hasVectorFigure: boolean;
	readonly hasSourceData: boolean;
	readonly passed: boolean;
	readonly issues: readonly string[];
}

/**
 * Publication-grade figure + source data gate:
 * Whenever outputs contain figure artifacts (.pdf/.svg/.png/etc.), verify that at least one
 * editable vector format (.pdf or .svg) AND a paired source data table (`source_data.{tsv,csv,xlsx}`)
 * are declared together.
 */
export function assessFigureSourceDataPairing(outputs: readonly string[]): FigureSourceDataAssessment {
	const figurePaths = outputs.filter((p) => FIGURE_EXT_RE.test(p));
	const vectorPaths = figurePaths.filter((p) => VECTOR_EXT_RE.test(p));
	const rasterOnlyPaths = figurePaths.filter((p) => !VECTOR_EXT_RE.test(p));
	const sourceDataPaths = outputs.filter((p) => SOURCE_DATA_RE.test(p));
	const hasFigures = figurePaths.length > 0;
	const hasVectorFigure = vectorPaths.length > 0;
	const hasSourceData = sourceDataPaths.length > 0;
	const issues: string[] = [];
	if (hasFigures && !hasVectorFigure) {
		issues.push(
			"Figure artifacts are raster-only; include an editable vector version (.pdf or .svg) for publication.",
		);
	}
	if (hasFigures && !hasSourceData) {
		issues.push(
			"Figure artifacts lack a paired source data table (e.g. source_data.tsv, source_data.csv, or source_data.xlsx).",
		);
	}
	return {
		hasFigures,
		figurePaths,
		vectorPaths,
		rasterOnlyPaths,
		sourceDataPaths,
		hasVectorFigure,
		hasSourceData,
		passed: !hasFigures || (hasVectorFigure && hasSourceData),
		issues,
	};
}

export interface NcbiSraSampleRow {
	readonly sampleName: string;
	readonly libraryId: string;
	readonly title: string;
	readonly libraryStrategy: string;
	readonly librarySource: string;
	readonly librarySelection: string;
	readonly libraryLayout: "paired" | "single";
	readonly platform: string;
	readonly instrumentModel: string;
	readonly designDescription: string;
	readonly filetype: string;
	readonly filename: string;
	readonly filename2?: string;
	readonly bioProjectAccession?: string;
}

export interface ReproducibilityBundleInput {
	readonly projectTitle: string;
	readonly assay: string;
	readonly commands: readonly string[];
	readonly environmentLock: Readonly<Record<string, unknown>>;
	readonly sraSamples?: readonly NcbiSraSampleRow[];
	readonly bioProjectAccession?: string;
	readonly codeRepositoryUrl?: string;
	readonly license?: string;
	readonly extraArtifactDigests?: Readonly<Record<string, string>>;
	readonly generatedAt?: string;
}

export interface ReproducibilityBundleFiles {
	readonly files: Readonly<Record<string, string>>;
	readonly checksums: Readonly<Record<string, string>>;
}

export interface BundleFileWriter {
	write(relativePath: string, content: string): Promise<void>;
}

const SRA_HEADERS = [
	"sample_name",
	"library_ID",
	"title",
	"library_strategy",
	"library_source",
	"library_selection",
	"library_layout",
	"platform",
	"instrument_model",
	"design_description",
	"filetype",
	"filename",
	"filename2",
	"bioproject_accession",
] as const;

function sanitizeTsvCell(value: string | undefined): string {
	return (value ?? "").replaceAll(/[\t\r\n]+/gu, " ").trim();
}

function assertSafeRelativePath(path: string): string {
	const normalized = path.replaceAll("\\", "/");
	if (
		!normalized ||
		normalized.startsWith("/") ||
		normalized.split("/").some((part) => part === ".." || part === "." || !part)
	) {
		throw new Error(`Artifact path escapes results directory: ${path}`);
	}
	return normalized;
}

function renderNcbiSraTsv(
	samples: readonly NcbiSraSampleRow[] | undefined,
	defaultBioProject: string,
): string {
	const rows = samples?.length
		? samples.map((s) =>
				[
					s.sampleName,
					s.libraryId,
					s.title,
					s.libraryStrategy,
					s.librarySource,
					s.librarySelection,
					s.libraryLayout,
					s.platform,
					s.instrumentModel,
					s.designDescription,
					s.filetype,
					s.filename,
					s.filename2 ?? "",
					s.bioProjectAccession ?? defaultBioProject,
				]
					.map(sanitizeTsvCell)
					.join("\t"),
			)
		: [
				[
					"SAMPLE_001",
					"LIB_001",
					"Replace with sample library title",
					"RNA-Seq",
					"TRANSCRIPTOMIC",
					"cDNA",
					"paired",
					"ILLUMINA",
					"Illumina NovaSeq 6000",
					"Replace with library prep protocol",
					"fastq",
					"SAMPLE_001_R1.fastq.gz",
					"SAMPLE_001_R2.fastq.gz",
					defaultBioProject,
				].join("\t"),
			];
	return `${[SRA_HEADERS.join("\t"), ...rows].join("\n")}\n`;
}

function renderAvailabilityStatement(input: ReproducibilityBundleInput): string {
	const bioProject = input.bioProjectAccession ?? "PRJNA_PENDING";
	const repoUrl = input.codeRepositoryUrl ?? "<INSERT_PUBLIC_CODE_REPOSITORY_URL>";
	const license = input.license ?? "MIT";
	return [
		`# Data and Code Availability — ${input.projectTitle}`,
		"",
		"## Data Availability",
		`Raw sequencing reads and processed matrices generated for this ${input.assay} study have been prepared for deposition in the NCBI Sequence Read Archive (SRA) under BioProject accession \`${bioProject}\` (submission metadata table: \`reproducibility/ncbi_sra_metadata.tsv\`). Source data underlying all main and supplementary figures are archived alongside editable vector graphics.`,
		"",
		"## Code Availability",
		`All deterministic analysis commands, pinned software environment specifications (\`reproducibility/environment.lock.json\`), and SHA-256 verification manifests (\`reproducibility/checksums.sha256\`) are archived in \`reproducibility/commands.sh\` and distributed under the ${license} license at ${repoUrl}.`,
		"",
	].join("\n");
}

function sanitizeCommentLine(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		out += code <= 0x1f || code === 0x7f ? " " : value[i];
	}
	return out.replaceAll(/\s+/gu, " ").trim();
}

function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Pure FAIR reproducibility bundle builder (zero `node:fs` imports, safe for library & readonly bundles).
 * Generates `reproducibility/{commands.sh,environment.lock.json,ncbi_sra_metadata.tsv,data_code_availability.md,checksums.sha256}`.
 */
export function buildReproducibilityBundleFiles(
	input: ReproducibilityBundleInput,
): ReproducibilityBundleFiles {
	const generatedAt = sanitizeCommentLine(input.generatedAt ?? new Date().toISOString());
	const commandsText = [
		"#!/usr/bin/env bash",
		"set -euo pipefail",
		`# Reproducible command log for ${sanitizeCommentLine(input.projectTitle)} (${sanitizeCommentLine(input.assay)})`,
		`# Generated: ${generatedAt}`,
		"",
		...input.commands.map((cmd) => cmd.trim()).filter(Boolean),
		"",
	].join("\n");
	const envLockText = `${JSON.stringify({ v: 1, generatedAt, assay: input.assay, ...input.environmentLock }, null, 2)}\n`;
	const sraText = renderNcbiSraTsv(input.sraSamples, input.bioProjectAccession ?? "PRJNA_PENDING");
	const availabilityText = renderAvailabilityStatement(input);

	const baseFiles: Record<string, string> = {
		"reproducibility/commands.sh": commandsText,
		"reproducibility/environment.lock.json": envLockText,
		"reproducibility/ncbi_sra_metadata.tsv": sraText,
		"reproducibility/data_code_availability.md": availabilityText,
	};

	const checksums: Record<string, string> = {};
	const lines: string[] = [];
	for (const [relPath, content] of Object.entries(baseFiles)) {
		const digest = sha256Text(content);
		checksums[relPath] = digest;
		lines.push(`${digest}  ${relPath}`);
	}
	for (const [rawPath, digest] of Object.entries(input.extraArtifactDigests ?? {})) {
		const safePath = assertSafeRelativePath(rawPath);
		if (!/^[0-9a-f]{64}$/u.test(digest)) throw new Error(`Invalid SHA-256 digest for ${safePath}`);
		checksums[safePath] = digest;
		lines.push(`${digest}  ${safePath}`);
	}

	const files: Record<string, string> = {
		...baseFiles,
		"reproducibility/checksums.sha256": `${lines.join("\n")}\n`,
	};
	return { files, checksums };
}

/** Write a FAIR reproducibility bundle through an injected atomic writer port. */
export async function writeReproducibilityBundle(
	input: ReproducibilityBundleInput,
	writer: BundleFileWriter,
): Promise<ReproducibilityBundleFiles> {
	const bundle = buildReproducibilityBundleFiles(input);
	for (const [relPath, content] of Object.entries(bundle.files)) {
		await writer.write(relPath, content);
	}
	return bundle;
}
