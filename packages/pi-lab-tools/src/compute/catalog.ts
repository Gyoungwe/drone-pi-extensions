import { createHash } from "node:crypto";
import type { ExecutionRoute, ResourceRequest } from "../contracts.js";

export const RNASEQ_PIPELINE = "nf-core/rnaseq";
export const RNASEQ_TEST_PROFILE = "test";
export const RNASEQ_REVISION = "3.18.0";
export const RNASEQ_COMMIT = "b96a75361a4f1d49aa969a2b1c68e3e607de06e8";
export const RNASEQ_CONTAINER = "quay.io/biocontainers/fastqc:0.12.1--hdfd78af_0";
export const RNASEQ_CONTAINER_DIGEST =
	"sha256:e194048df39c3145d9b4e0a14f4da20b59d59250465b6f2a9cb698445fd45900";

export interface RnaseqIntentInput {
	readonly intent: string;
	readonly samplesheet?: string;
	readonly taskId?: string;
	readonly hostAlias?: string;
	readonly profile?: string;
	readonly genome?: string;
	readonly strandedness?: "unstranded" | "forward" | "reverse";
	readonly executionMode?: "fixture" | "production";
	readonly remoteWorkDir?: string;
	readonly outdir?: string;
	readonly resources?: ResourceRequest;
}

export interface RnaseqRunConfig {
	samplesheet: string;
	inputStage?: "fastq" | "counts";
	profile?: string;
	nfCoreRevision?: string;
	genome?: string;
	outdir?: string;
	strandedness?: "unstranded" | "forward" | "reverse";
}

export interface ComputeWorkflowSpec {
	readonly version: 1;
	readonly id: string;
	readonly name: string;
	readonly entrypoint: string;
	readonly modules: readonly string[];
	readonly inputs: readonly { name: string; type: string; param: string }[];
	readonly steps: readonly {
		id: string;
		module: string;
		inputs: Record<string, { input: string }>;
		params: Record<string, string>;
	}[];
	readonly outputs: readonly { name: string; type: string; from: string }[];
	readonly parameters: Record<string, string>;
	readonly metadata: Record<string, string>;
}

export interface ComputeTaskBinding {
	readonly version: 1;
	readonly taskId: string;
	readonly routeId: "rnaseq";
	readonly workflowId: "rnaseq";
	readonly pipeline: string;
	readonly hostAlias: string;
	readonly workflowSpecSha256: string;
	readonly samplesheet: string;
	readonly outdir?: string;
	readonly remoteWorkDir?: string;
	readonly revision: string;
	readonly profile: string;
	readonly executionMode: "fixture" | "production";
	readonly idempotencyKey: string;
}

export interface RnaseqJobSpec {
	readonly jobId: string;
	readonly idempotencyKey: string;
	readonly hostAlias: string;
	readonly workflow: {
		name: string;
		version: string;
		source: "nf-core";
		specHash: string;
		profile?: string;
		parameters?: Record<string, string>;
	};
	readonly remoteWorkDir?: string;
	readonly resources?: ResourceRequest;
	readonly remoteRead: readonly string[];
	readonly remoteWrite?: readonly string[];
	readonly outputs?: readonly string[];
}

export interface RnaseqExecutionPlan {
	readonly route: ExecutionRoute;
	readonly workflowSpec: ComputeWorkflowSpec;
	readonly binding: ComputeTaskBinding;
	readonly job: RnaseqJobSpec;
}

export interface RnaseqPreflight {
	readonly ok: boolean;
	readonly route?: ExecutionRoute;
	readonly workflowSpec?: ComputeWorkflowSpec;
	readonly binding?: ComputeTaskBinding;
	readonly job?: RnaseqJobSpec;
	readonly workflowSpecSha256?: string;
	readonly errors: readonly string[];
	readonly warnings: readonly string[];
}

export function validateRnaseqConfig(config: RnaseqRunConfig): void {
	if (!config.samplesheet || config.samplesheet.startsWith("-") || config.samplesheet.includes(".."))
		throw new Error("RNA-seq samplesheet must be a bounded path");
	if (config.inputStage === "counts")
		throw new Error(
			"RNA-seq FASTQ workflow cannot be started from existing counts; use a counts-stage workflow",
		);
	if (config.profile && !/^[A-Za-z0-9_.-]+$/u.test(config.profile))
		throw new Error("Invalid Nextflow profile");
	if (config.nfCoreRevision && !/^[A-Za-z0-9_.-]+$/u.test(config.nfCoreRevision))
		throw new Error("Invalid nf-core revision");
	if (config.genome && !/^[A-Za-z0-9_.-]+$/u.test(config.genome)) throw new Error("Invalid genome name");
	if (config.outdir && (config.outdir.startsWith("-") || config.outdir.includes("..")))
		throw new Error("Output directory must be bounded");
}

export function createRnaseqWorkflowSpec(config: RnaseqRunConfig): ComputeWorkflowSpec {
	validateRnaseqConfig(config);
	const profile = config.profile ?? RNASEQ_TEST_PROFILE;
	const revision = config.nfCoreRevision ?? RNASEQ_REVISION;
	return {
		version: 1,
		id: "rnaseq",
		name: "Bulk RNA-seq QC and quantification",
		entrypoint: "rnaseq",
		modules: [RNASEQ_PIPELINE],
		inputs: [{ name: "samplesheet", type: "samplesheet", param: "input" }],
		steps: [
			{
				id: "rnaseq",
				module: RNASEQ_PIPELINE,
				inputs: { samplesheet: { input: "samplesheet" } },
				params: { profile },
			},
		],
		outputs: [
			{ name: "multiqc", type: "report", from: "step:rnaseq.multiqc" },
			{ name: "counts", type: "counts", from: "step:rnaseq.counts" },
		],
		parameters: {
			input: config.samplesheet,
			revision,
			...(config.genome ? { genome: config.genome } : {}),
			...(config.outdir ? { outdir: config.outdir } : {}),
			...(config.strandedness ? { strandedness: config.strandedness } : {}),
		},
		metadata: {
			pipeline: RNASEQ_PIPELINE,
			profile,
			revision,
			commit: RNASEQ_COMMIT,
			container: RNASEQ_CONTAINER,
			containerDigest: RNASEQ_CONTAINER_DIGEST,
		},
	};
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>).sort();
	return `{${keys
		.map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
		.join(",")}}`;
}

export function hashWorkflowSpec(spec: ComputeWorkflowSpec): string {
	return createHash("sha256").update(canonicalJson(spec)).digest("hex");
}
