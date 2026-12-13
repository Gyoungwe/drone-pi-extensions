/**
 * Pi ToolDefinition wrapper for `omics_fetch` (full entry `dist/index.mjs` only).
 * Supports three modes inside a trusted workspace:
 * - "manifest" (default): GEO/SRA -> ENA run manifest + nf-core/rnaseq samplesheet.csv
 * - "fastq": HTTP Range resumable FASTQ downloads + streaming MD5 check + local samplesheet.csv
 * - "genome": NCBI Datasets v2 GET-only genome zip + PK\x03\x04 check + SHA-256 receipt
 */

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { DATA_COMPUTE_NAMESPACE } from "../contracts.js";
import {
	type OmicsFetchContextLike,
	type OmicsFetchDeps,
	type OmicsFetchDetails,
	type OmicsFetchMode,
	runOmicsFastqFetch,
	runOmicsGenomeFetch,
	runOmicsManifestFetch,
} from "./omics-fetch-io.js";
import type { Strandedness } from "./omics-manifest.js";

const omicsFetchParams = Type.Object({
	mode: Type.Optional(
		Type.Union([Type.Literal("manifest"), Type.Literal("fastq"), Type.Literal("genome")], {
			description:
				'Fetch mode: "manifest" (default: write ena-runs.json + samplesheet.csv), "fastq" (resumable FASTQ download + MD5 check), or "genome" (NCBI Datasets v2 ZIP + SHA-256 receipt)',
		}),
	),
	accession: Type.String({
		minLength: 1,
		maxLength: 120,
		description: "GEO/BioProject/SRA accession (GSE…, PRJNA…, SRP…, SRR…) or genome assembly (GCF_…, GCA_…)",
	}),
	outputDir: Type.String({
		minLength: 1,
		maxLength: 500,
		description: "Target directory inside the trusted workspace (e.g. data/GSE60424)",
	}),
	runAccessions: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
			maxItems: 200,
			description: "fastq mode only: optional subset of ENA/SRA run accessions to download",
		}),
	),
	maxRuns: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 200,
			description: "fastq mode only: maximum number of runs to download (default 4)",
		}),
	),
	strandedness: Type.Optional(
		Type.Union(
			[Type.Literal("auto"), Type.Literal("forward"), Type.Literal("reverse"), Type.Literal("unstranded")],
			{ description: 'nf-core/rnaseq strandedness column value (default "auto")' },
		),
	),
	mirrorPrefix: Type.Optional(
		Type.String({
			maxLength: 300,
			description: "Optional HTTPS mirror prefix replacing https://ftp.sra.ebi.ac.uk",
		}),
	),
	localPaths: Type.Optional(
		Type.Boolean({
			description: "manifest mode only: emit local fastq/<filename> paths instead of HTTPS URLs",
		}),
	),
	includeAnnotationTypes: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
			maxItems: 20,
			description:
				"genome mode only: NCBI Datasets v2 annotation types (default GENOME_FASTA, GENOME_GFF, PROT_FASTA)",
		}),
	),
});

function formatOmicsFetchSummary(details: OmicsFetchDetails): string {
	if (details.mode === "manifest") {
		return [
			`Wrote ENA manifest (${details.runCount ?? 0} run(s)) for ${details.accession}${details.resolvedAccession && details.resolvedAccession !== details.accession ? ` -> ${details.resolvedAccession}` : ""}.`,
			`Manifest: ${details.manifestPath}`,
			`Samplesheet: ${details.samplesheetPath}`,
		].join("\n");
	}
	if (details.mode === "fastq") {
		const files = details.downloadedFiles ?? [];
		const skipped = files.filter((f) => f.skipped).length;
		const resumed = files.filter((f) => f.resumed).length;
		return [
			`Downloaded ${files.length} FASTQ file(s) across ${details.runCount ?? 0} run(s) (${resumed} resumed, ${skipped} skipped via matching MD5).`,
			`Manifest: ${details.manifestPath}`,
			`Samplesheet: ${details.samplesheetPath}`,
		].join("\n");
	}
	return [
		`Downloaded NCBI Datasets genome package for ${details.accession} (${details.bytes ?? 0} bytes).`,
		`ZIP: ${details.zipPath}`,
		`SHA-256: ${details.sha256}`,
		`Receipt: ${details.receiptPath}`,
	].join("\n");
}

export function makeOmicsFetchTool(
	deps: OmicsFetchDeps = {},
): ToolDefinition<typeof omicsFetchParams, OmicsFetchDetails> {
	return {
		name: "omics_fetch",
		label: "Public omics & genome fetch",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		description:
			"Download public omics manifests, resumable MD5-verified FASTQ files (with nf-core/rnaseq samplesheet.csv), or NCBI Datasets v2 genome ZIP packages into a trusted workspace.（下载GEO/SRA测序数据与参考基因组）",
		promptSnippet:
			"omics_fetch({mode?:manifest|fastq|genome, accession, outputDir, runAccessions?, maxRuns?, strandedness?, includeAnnotationTypes?})",
		parameters: omicsFetchParams,
		execute: async (_id, input, signal, _update, ctx): Promise<AgentToolResult<OmicsFetchDetails>> => {
			const mode: OmicsFetchMode = input.mode ?? "manifest";
			const context = ctx as OmicsFetchContextLike | undefined;
			const strandedness = input.strandedness as Strandedness | undefined;
			let details: OmicsFetchDetails;
			if (mode === "manifest") {
				details = await runOmicsManifestFetch({
					accession: input.accession,
					outputDir: input.outputDir,
					strandedness,
					mirrorPrefix: input.mirrorPrefix,
					localPaths: input.localPaths,
					ctx: context,
					deps,
					signal,
				});
			} else if (mode === "fastq") {
				details = await runOmicsFastqFetch({
					accession: input.accession,
					outputDir: input.outputDir,
					runAccessions: input.runAccessions,
					maxRuns: input.maxRuns,
					strandedness,
					mirrorPrefix: input.mirrorPrefix,
					ctx: context,
					deps,
					signal,
				});
			} else {
				details = await runOmicsGenomeFetch({
					accession: input.accession,
					outputDir: input.outputDir,
					includeAnnotationTypes: input.includeAnnotationTypes,
					ctx: context,
					deps,
					signal,
				});
			}
			return {
				content: [{ type: "text", text: formatOmicsFetchSummary(details) }],
				details,
			};
		},
	};
}
