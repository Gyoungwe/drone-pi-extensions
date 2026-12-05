import type {
	AnalysisComputePlanInput,
	AnalysisContext,
	AnalysisDomain,
	AnalysisReviewCheck,
} from "./analysis-contract.js";
import {
	type AnalysisAdapter,
	type AnalysisAdapterPlan,
	type AnalysisArtifactEvidence,
	adapterSnapshotSha256,
	methodIdentity,
	recordEvidence,
	requiredOutputs,
} from "./registry.js";

interface DomainAdapterBlueprint {
	readonly id: string;
	readonly aliases: readonly string[];
	readonly domain: AnalysisDomain;
	readonly workflowId: string;
	readonly inputId: string;
	readonly inputFormats: readonly string[];
	readonly requiredOutputPaths: readonly string[];
	readonly outputSpecs: readonly {
		id: string;
		type: "file" | "table" | "metric";
		formats: readonly string[];
	}[];
	readonly evidenceTypes: readonly string[];
	readonly requiredEvidenceFlags: readonly string[];
	readonly reviewInstructions: string;
	readonly warning: string;
}

function qcRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function readJsonArtifact(
	artifact: AnalysisArtifactEvidence | undefined,
): Record<string, unknown> | undefined {
	if (!artifact?.text) return undefined;
	try {
		return qcRecord(JSON.parse(artifact.text));
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

function buildDomainPlan(
	adapter: AnalysisAdapter,
	blueprint: DomainAdapterBlueprint,
	context: AnalysisContext,
	spec: AnalysisComputePlanInput,
	value: unknown,
): AnalysisAdapterPlan {
	const evidence = recordEvidence(value);
	const method = methodIdentity(evidence.method);
	const outputs = requiredOutputs(spec);
	const missingOutputs = blueprint.requiredOutputPaths.filter((path) => !outputs.includes(path));
	const missingFlags = blueprint.requiredEvidenceFlags.filter((flag) => evidence[flag] !== true);
	const hasFiles = Boolean(spec.dataDesign?.dataset?.files?.length);
	const ready = hasFiles && missingOutputs.length === 0 && missingFlags.length === 0;
	const gates = ready
		? []
		: [
				{
					code: "missing-data" as const,
					severity: "pause" as const,
					message:
						missingOutputs.length > 0
							? `${blueprint.id} contract is missing required outputs: ${missingOutputs.join(", ")}`
							: missingFlags.length > 0
								? `${blueprint.id} requires validated evidence flags: ${missingFlags.join(", ")}`
								: `${blueprint.id} requires at least one declared dataset file.`,
					evidenceKey: `${blueprint.id}-inputs`,
				},
			];
	return {
		method,
		requiredOutputs: outputs,
		adapterSnapshotSha256: adapterSnapshotSha256(adapter),
		assessment: {
			ok: ready,
			inferentialClaimsAllowed: ready && context.mode === "inferential",
			gates,
			warnings: [blueprint.warning],
		},
	};
}

function reviewDomainArtifacts(
	blueprint: DomainAdapterBlueprint,
	artifacts: readonly AnalysisArtifactEvidence[],
): readonly AnalysisReviewCheck[] {
	return blueprint.requiredOutputPaths.map((reqPath) => {
		const found = artifacts.find((item) => item.path === reqPath || item.path.endsWith(`/${reqPath}`));
		const hasContent = Boolean(found?.text && found.text.trim().length > 0);
		if (reqPath.endsWith(".json")) {
			const parsed = readJsonArtifact(found);
			return {
				id: `${blueprint.id}:${reqPath}`,
				passed: Boolean(parsed && Object.keys(parsed).length > 0),
				detail: `Expected non-empty JSON QC artifact at ${reqPath}.`,
			};
		}
		return {
			id: `${blueprint.id}:${reqPath}`,
			passed: hasContent,
			detail: `Expected non-empty artifact at ${reqPath}.`,
		};
	});
}

function makeDomainAdapter(blueprint: DomainAdapterBlueprint): AnalysisAdapter {
	const adapter: AnalysisAdapter = {
		identity: { id: blueprint.id, version: "1.0.0" },
		contract: {
			schemaVersion: 1,
			assay: blueprint.id,
			domain: blueprint.domain,
			researchStages: ["design", "readiness", "execution", "review", "delivery"],
			inputs: [
				{ id: blueprint.inputId, type: "file", required: true, formats: blueprint.inputFormats },
				{ id: "study-design", type: "metadata", required: true },
			],
			outputs: blueprint.outputSpecs.map((spec) => ({ ...spec, required: true })),
			capabilities: ["analysis", "files", "coding"],
			sideEffects: ["read-only", "code-execution", "project-write"],
			evidenceTypes: blueprint.evidenceTypes,
			workflow: { id: blueprint.workflowId, version: "1.0.0" },
		},
		reviewInstructions: blueprint.reviewInstructions,
		supports(assay: string): boolean {
			const normalized = assay.trim().toLowerCase();
			return normalized === blueprint.id || blueprint.aliases.includes(normalized);
		},
		buildPlan(context: AnalysisContext, spec: AnalysisComputePlanInput, value: unknown): AnalysisAdapterPlan {
			return buildDomainPlan(adapter, blueprint, context, spec, value);
		},
		reviewResults(
			_context: AnalysisContext,
			artifacts: readonly AnalysisArtifactEvidence[],
		): readonly AnalysisReviewCheck[] {
			return reviewDomainArtifacts(blueprint, artifacts);
		},
	};
	return adapter;
}

export class ScrnaSeqAdapter implements AnalysisAdapter {
	private readonly inner = makeDomainAdapter({
		id: "scrna-seq",
		aliases: ["scrnaseq", "single-cell", "spatial-transcriptomics"],
		domain: "transcriptomics",
		workflowId: "drone/scrna-seq",
		inputId: "count-matrix-or-h5ad",
		inputFormats: ["h5ad", "h5", "mtx", "rds", "fastq.gz"],
		requiredOutputPaths: ["scrna/qc-summary.json", "scrna/markers.tsv"],
		outputSpecs: [
			{ id: "qc-summary", type: "metric", formats: ["json"] },
			{ id: "markers", type: "table", formats: ["tsv", "csv"] },
		],
		evidenceTypes: ["scrna-qc", "cell-markers", "doublet-check", "batch-diagnostics"],
		requiredEvidenceFlags: ["qcThresholdsResolved", "batchStructureChecked"],
		reviewInstructions:
			"Verify mitochondrial filtering, doublet detection, donor/batch replication, and marker gene statistics.",
		warning:
			"Cell-level pseudo-replication inflates p-values; inferential comparisons require donor-level pseudobulk replicates.",
	});
	readonly identity = this.inner.identity;
	readonly contract = this.inner.contract;
	readonly reviewInstructions = this.inner.reviewInstructions;
	supports = (assay: string) => this.inner.supports(assay);
	buildPlan = (ctx: AnalysisContext, spec: AnalysisComputePlanInput, value: unknown) =>
		this.inner.buildPlan(ctx, spec, value);
	reviewResults = (ctx: AnalysisContext, artifacts: readonly AnalysisArtifactEvidence[]) =>
		this.inner.reviewResults(ctx, artifacts);
}

export class PhylogenomicsAdapter implements AnalysisAdapter {
	private readonly inner = makeDomainAdapter({
		id: "phylogenomics",
		aliases: ["comparative-genomics", "synteny", "positive-selection"],
		domain: "genomics",
		workflowId: "drone/phylogenomics",
		inputId: "ortholog-alignments",
		inputFormats: ["fasta", "fa", "gff3", "nwk"],
		requiredOutputPaths: ["phylo/tree.nwk", "phylo/alignment-qc.json"],
		outputSpecs: [
			{ id: "species-tree", type: "file", formats: ["nwk", "treefile"] },
			{ id: "alignment-qc", type: "metric", formats: ["json"] },
		],
		evidenceTypes: ["phylogenetic-tree", "alignment-qc", "selection-test", "synteny-blocks"],
		requiredEvidenceFlags: ["outgroupResolved", "orthologyValidated"],
		reviewInstructions:
			"Verify taxon sampling, alignment occupancy, substitution model selection, and bootstrap/UFBoot support.",
		warning:
			"ILS, paralogy, and saturation can mislead gene trees; report concatenation and coalescent support.",
	});
	readonly identity = this.inner.identity;
	readonly contract = this.inner.contract;
	readonly reviewInstructions = this.inner.reviewInstructions;
	supports = (assay: string) => this.inner.supports(assay);
	buildPlan = (ctx: AnalysisContext, spec: AnalysisComputePlanInput, value: unknown) =>
		this.inner.buildPlan(ctx, spec, value);
	reviewResults = (ctx: AnalysisContext, artifacts: readonly AnalysisArtifactEvidence[]) =>
		this.inner.reviewResults(ctx, artifacts);
}

export class VariantCallingAdapter implements AnalysisAdapter {
	private readonly inner = makeDomainAdapter({
		id: "variant-calling",
		aliases: ["wgs-variants", "wes-variants", "somatic-variants", "medical-genetics"],
		domain: "genomics",
		workflowId: "drone/variant-calling",
		inputId: "aligned-reads-or-vcf",
		inputFormats: ["bam", "cram", "vcf", "vcf.gz", "fastq.gz"],
		requiredOutputPaths: ["variants/filtered.vcf", "variants/qc-metrics.json"],
		outputSpecs: [
			{ id: "filtered-variants", type: "file", formats: ["vcf", "vcf.gz"] },
			{ id: "variant-qc", type: "metric", formats: ["json"] },
		],
		evidenceTypes: ["filtered-vcf", "variant-qc", "titv-ratio", "coverage-depth"],
		requiredEvidenceFlags: ["referenceBuildPinned", "callingFiltersResolved"],
		reviewInstructions:
			"Verify reference genome build consistency (e.g. GRCh38), coverage depth, Ti/Tv ratio, and population filtering.",
		warning: "Variant pathogenicity claims require pinned coordinates and ClinVar/gnomAD cross-validation.",
	});
	readonly identity = this.inner.identity;
	readonly contract = this.inner.contract;
	readonly reviewInstructions = this.inner.reviewInstructions;
	supports = (assay: string) => this.inner.supports(assay);
	buildPlan = (ctx: AnalysisContext, spec: AnalysisComputePlanInput, value: unknown) =>
		this.inner.buildPlan(ctx, spec, value);
	reviewResults = (ctx: AnalysisContext, artifacts: readonly AnalysisArtifactEvidence[]) =>
		this.inner.reviewResults(ctx, artifacts);
}

export class MicrobiomeAdapter implements AnalysisAdapter {
	private readonly inner = makeDomainAdapter({
		id: "microbiome",
		aliases: ["metagenomics", "virome", "16s-amplicon"],
		domain: "bioinformatics",
		workflowId: "drone/microbiome",
		inputId: "metagenomic-reads",
		inputFormats: ["fastq", "fastq.gz", "biom", "tsv"],
		requiredOutputPaths: ["microbiome/taxonomy-table.tsv", "microbiome/qc-summary.json"],
		outputSpecs: [
			{ id: "taxonomy-table", type: "table", formats: ["tsv", "csv", "biom"] },
			{ id: "microbiome-qc", type: "metric", formats: ["json"] },
		],
		evidenceTypes: ["taxonomy-table", "microbiome-qc", "negative-control-check", "diversity-metrics"],
		requiredEvidenceFlags: ["hostDepletionChecked", "negativeControlReviewed"],
		reviewInstructions:
			"Verify host read depletion, extraction negative controls, compositional normalization, and database version pinning.",
		warning: "Microbiome abundances are compositional; use CLR or count-model differential tests.",
	});
	readonly identity = this.inner.identity;
	readonly contract = this.inner.contract;
	readonly reviewInstructions = this.inner.reviewInstructions;
	supports = (assay: string) => this.inner.supports(assay);
	buildPlan = (ctx: AnalysisContext, spec: AnalysisComputePlanInput, value: unknown) =>
		this.inner.buildPlan(ctx, spec, value);
	reviewResults = (ctx: AnalysisContext, artifacts: readonly AnalysisArtifactEvidence[]) =>
		this.inner.reviewResults(ctx, artifacts);
}
