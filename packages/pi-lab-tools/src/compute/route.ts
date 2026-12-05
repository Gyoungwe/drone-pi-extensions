import { createHash } from "node:crypto";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import type { ExecutionRoute, ResourceRequest } from "../contracts.js";
import {
	buildComputeBindingAndJob,
	COMPUTE_PIPELINE_CATALOG,
	type ComputePipelineId,
	createPipelineWorkflowSpec,
	hashWorkflowSpec,
	RNASEQ_PIPELINE,
	RNASEQ_TEST_PROFILE,
	type RnaseqExecutionPlan,
	type RnaseqIntentInput,
	type RnaseqPreflight,
} from "./catalog.js";
import { buildHpcJobTemplates, detectHpcCapabilities, type HpcJobTemplates } from "./hpc-scheduler.js";

const MAX_INTENT_LENGTH = 400;
const FIXTURE_HOST = "fixture-local";

function cleanIntent(value: string): string {
	if (typeof value !== "string") throw new Error("RNA-seq intent must be text");
	const intent = value.replaceAll(/\s+/gu, " ").trim();
	if (!intent || intent.length > MAX_INTENT_LENGTH) throw new Error("RNA-seq intent is empty or too long");
	return intent;
}

function safeIdentifier(value: string, label: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) throw new Error(`Invalid ${label}`);
	return value;
}

function safeBoundedToken(value: string, label: string, maxLength: number): string {
	if (value.length < 1 || value.length > maxLength || !/^[A-Za-z0-9_,.-]+$/u.test(value))
		throw new Error(`Invalid ${label}`);
	return value;
}

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function safePath(value: string, label: string): string {
	if (
		!value ||
		value.length > 1024 ||
		hasControlChars(value) ||
		value.startsWith("-") ||
		value.includes("..")
	)
		throw new Error(`${label} must be a bounded path`);
	return value;
}

function safeAbsolutePath(value: string, label: string): string {
	const checked = safePath(value, label);
	if (!checked.startsWith("/"))
		throw new Error(`${label} must be an absolute remote path for production execution`);
	return checked;
}

function safeRunnerOutputPath(value: string, label: string): string {
	const checked = safePath(value, label);
	if (checked.startsWith("/"))
		throw new Error(`${label} must be relative to the runner output root for production execution`);
	return checked;
}

function safeResources(value: ResourceRequest | undefined): ResourceRequest | undefined {
	if (!value) return undefined;
	const entries: Array<[keyof ResourceRequest, number | undefined]> = [
		["cpus", value.cpus],
		["memoryBytes", value.memoryBytes],
		["wallTimeSeconds", value.wallTimeSeconds],
	];
	for (const [label, amount] of entries) {
		if (amount === undefined) continue;
		if (!Number.isSafeInteger(amount) || amount <= 0)
			throw new Error(`RNA-seq ${label} must be a positive safe integer when provided`);
	}
	return { ...value };
}

function parameterFromIntent(intent: string, pattern: RegExp): string | undefined {
	const match = pattern.exec(intent);
	return match?.[1] ? match[1].replaceAll(/[),.;]+$/gu, "") : undefined;
}

function taskIdFor(input: RnaseqIntentInput, route: ExecutionRoute): string {
	if (input.taskId) return safeIdentifier(input.taskId, "task id");
	const fingerprint = createHash("sha256")
		.update(
			JSON.stringify({
				intent: route.intent,
				route,
				hostAlias: input.hostAlias,
				remoteWorkDir: input.remoteWorkDir,
				outdir: input.outdir,
				resources: input.resources,
				executionMode: input.executionMode ?? "production",
			}),
		)
		.digest("hex")
		.slice(0, 20);
	return `rnaseq-${fingerprint}`;
}

/** Resolve only supported bulk RNA-seq FASTQ intents; returns null for unrelated requests. */
export function routeRnaseqIntent(
	input: string | RnaseqIntentInput,
	options: Omit<RnaseqIntentInput, "intent"> = {},
): ExecutionRoute | null {
	const value: RnaseqIntentInput = typeof input === "string" ? { ...options, intent: input } : input;
	const intent = cleanIntent(value.intent);
	if (
		/(?:single[- ]?cell|scrna|sc\s*rna|单细胞|counts?\s*(?:matrix|data)|计数矩阵|from\s+counts|counts[- ]stage|已有\s*counts)/iu.test(
			intent,
		)
	)
		return null;
	if (!/(?:rna(?:[- ]?seq(?:uencing)?|\s+sequencing)|rna测序|转录组|转录组学|transcriptom)/iu.test(intent))
		return null;
	if (/(?:differential|差异|deSeq2|富集|pathway|火山图|gsea)/iu.test(intent)) return null;
	const samplesheetValue =
		value.samplesheet ??
		parameterFromIntent(
			intent,
			/(?:samplesheet|sample\s*sheet|样本表)\s*(?:=|:|是|为|of|is|at)?\s*([^\s,;]+)/iu,
		);
	if (!samplesheetValue) throw new Error("RNA-seq samplesheet is required; provide the staged remote path");
	const samplesheet = safePath(samplesheetValue, "RNA-seq samplesheet");
	const profile =
		value.profile ??
		parameterFromIntent(intent, /(?:profile|配置)\s*(?:=|:|是|为|is)?\s*([A-Za-z0-9_.-]+)/iu) ??
		RNASEQ_TEST_PROFILE;
	safeBoundedToken(profile, "RNA-seq profile", 64);
	const genome =
		value.genome ??
		parameterFromIntent(intent, /(?:genome|参考基因组|基因组)\s*(?:=|:|是|为|is)?\s*([A-Za-z0-9_.-]+)/iu);
	if (genome) safeBoundedToken(genome, "RNA-seq genome", 128);
	if (value.strandedness && !["unstranded", "forward", "reverse"].includes(value.strandedness))
		throw new Error("Invalid RNA-seq strandedness");
	return {
		version: 1,
		routeId: "rnaseq",
		intent,
		workflow: "rnaseq",
		pipeline: RNASEQ_PIPELINE,
		inputStage: "fastq",
		profile,
		samplesheet,
		...(genome ? { genome } : {}),
		...(value.outdir ? { outdir: safePath(value.outdir, "RNA-seq output directory") } : {}),
		...(value.remoteWorkDir
			? { remoteWorkDir: safePath(value.remoteWorkDir, "RNA-seq remote work directory") }
			: {}),
		...(value.strandedness ? { strandedness: value.strandedness } : {}),
	};
}

function resolveRnaseqPaths(
	normalized: RnaseqIntentInput,
	route: ReturnType<typeof routeRnaseqIntent> & object,
	executionMode: "fixture" | "production",
) {
	const remoteWorkDir = normalized.remoteWorkDir
		? executionMode === "production"
			? safeAbsolutePath(normalized.remoteWorkDir, "RNA-seq remote work directory")
			: safePath(normalized.remoteWorkDir, "RNA-seq remote work directory")
		: undefined;
	const outdir = normalized.outdir
		? executionMode === "production"
			? safeRunnerOutputPath(normalized.outdir, "RNA-seq output directory")
			: safePath(normalized.outdir, "RNA-seq output directory")
		: undefined;
	if (executionMode === "production" && !route.samplesheet.startsWith("/"))
		throw new Error("Production RNA-seq execution requires an absolute staged remote samplesheet path");
	if (executionMode === "production" && !outdir)
		throw new Error(
			"Production RNA-seq execution requires an output directory relative to the runner output root",
		);
	return { remoteWorkDir, outdir };
}

export interface ComputeExecutionPlan extends RnaseqExecutionPlan {
	readonly pipelineId: ComputePipelineId;
	readonly hpc?: HpcJobTemplates;
}

export interface ComputePreflight extends RnaseqPreflight {
	readonly pipelineId?: ComputePipelineId;
	readonly hpc?: HpcJobTemplates;
}

function detectPipelineId(intent: string): ComputePipelineId | null {
	if (/(?:snakemake|snakefile)/iu.test(intent)) return "snakemake";
	if (/(?:nf-core\/sarek|\bsarek\b|variant\s*call|gatk|germline|somatic|wgs|wes|变异检测)/iu.test(intent))
		return "sarek";
	if (/(?:phylogen|iq-?tree|astral|orthofinder|synteny|mcscanx|系统发育|建树|共线性|正选择)/iu.test(intent))
		return "phylogenomics";
	if (/(?:genome\s*assembl|de\s*novo\s*assembl|hifiasm|\bflye\b|spades|基因组组装|组装管线)/iu.test(intent))
		return "assembly";
	if (
		/(?:nf-core\/scrnaseq|\bscrnaseq\b|(?:single[- ]?cell|单细胞).*(?:fastq|quantif|cellranger|starsolo|定量))/iu.test(
			intent,
		)
	)
		return "scrnaseq";
	return null;
}

/** Resolve any supported bioinformatics compute pipeline intent (bulk/scRNA-seq, sarek, snakemake, phylogenomics, assembly). */
export function routeComputeIntent(
	input: string | RnaseqIntentInput,
	options: Omit<RnaseqIntentInput, "intent"> = {},
): { pipelineId: ComputePipelineId; route: ExecutionRoute } | null {
	const value: RnaseqIntentInput = typeof input === "string" ? { ...options, intent: input } : input;
	const bulk = routeRnaseqIntent(value);
	if (bulk) return { pipelineId: "rnaseq", route: bulk };
	const intent = cleanIntent(value.intent);
	const pipelineId = detectPipelineId(intent);
	if (!pipelineId) return null;
	if (/(?:clustering|differential|差异|deseq2|富集|pathway|火山图|gsea|from\s+counts)/iu.test(intent))
		return null;
	const samplesheetValue =
		value.samplesheet ??
		parameterFromIntent(
			intent,
			/(?:samplesheet|sample\s*sheet|样本表)\s*(?:=|:|是|为|of|is|at)?\s*([^\s,;]+)/iu,
		);
	if (!samplesheetValue)
		throw new Error(`${pipelineId} samplesheet is required; provide the staged remote path`);
	const samplesheet = safePath(samplesheetValue, `${pipelineId} samplesheet`);
	const profile =
		value.profile ??
		parameterFromIntent(intent, /(?:profile|配置)\s*(?:=|:|是|为|is)?\s*([A-Za-z0-9_,.-]+)/iu) ??
		RNASEQ_TEST_PROFILE;
	safeBoundedToken(profile, `${pipelineId} profile`, 64);
	const genome =
		value.genome ??
		parameterFromIntent(intent, /(?:genome|参考基因组|基因组)\s*(?:=|:|是|为|is)?\s*([A-Za-z0-9_.-]+)/iu);
	if (genome) safeBoundedToken(genome, `${pipelineId} genome`, 128);
	const entry = COMPUTE_PIPELINE_CATALOG[pipelineId];
	return {
		pipelineId,
		route: {
			version: 1,
			routeId: "rnaseq",
			intent,
			workflow: "rnaseq",
			pipeline: entry.pipeline,
			inputStage: "fastq",
			profile,
			samplesheet,
			...(genome ? { genome } : {}),
			...(value.outdir ? { outdir: safePath(value.outdir, `${pipelineId} output directory`) } : {}),
			...(value.remoteWorkDir
				? { remoteWorkDir: safePath(value.remoteWorkDir, `${pipelineId} remote work directory`) }
				: {}),
		},
	};
}

/** Build and validate a declarative compute execution plan (including HPC Apptainer/Slurm/PBS templates when applicable). */
export function planRnaseqExecution(input: string | RnaseqIntentInput): ComputeExecutionPlan {
	const normalized: RnaseqIntentInput = typeof input === "string" ? { intent: input } : input;
	const resolved = routeComputeIntent(normalized);
	if (!resolved) throw new Error("Intent is not a supported bioinformatics compute execution request");
	const { pipelineId, route } = resolved;
	const entry = COMPUTE_PIPELINE_CATALOG[pipelineId];
	const executionMode = normalized.executionMode ?? "production";
	if (executionMode !== "fixture" && executionMode !== "production")
		throw new Error("Invalid compute execution mode");
	if (executionMode === "production" && !normalized.hostAlias)
		throw new Error("Production execution requires a registered host alias");
	const hostAlias = safeIdentifier(normalized.hostAlias ?? FIXTURE_HOST, "compute host alias");
	const resources = safeResources(normalized.resources);
	const { remoteWorkDir, outdir } = resolveRnaseqPaths(normalized, route, executionMode);
	const capabilities = detectHpcCapabilities({
		schedulers: normalized.hpcSchedulers,
		containers: normalized.containerRuntimes,
		profile: route.profile,
	});
	const hpc = capabilities.isHpc
		? buildHpcJobTemplates({
				jobName: `${pipelineId}-${hostAlias}`,
				engine: entry.engine,
				pipeline: entry.pipeline,
				revision: entry.revision,
				samplesheet: route.samplesheet,
				outdir,
				genome: route.genome,
				resources,
				workDir: remoteWorkDir,
				capabilities,
			})
		: undefined;
	const extraMeta: Record<string, string> = hpc
		? {
				hpcScheduler: hpc.scheduler,
				hpcContainerRuntime: hpc.containerRuntime,
				hpcDryRunCommand: hpc.dryRunCommand,
				...(hpc.submitCommand ? { hpcSubmitCommand: hpc.submitCommand } : {}),
			}
		: {};
	const workflowSpec = createPipelineWorkflowSpec(
		pipelineId,
		{
			samplesheet: route.samplesheet,
			profile: route.profile,
			...(route.genome ? { genome: route.genome } : {}),
			...(route.strandedness ? { strandedness: route.strandedness } : {}),
			...(outdir ? { outdir } : {}),
		},
		extraMeta,
	);
	const workflowSpecSha256 = hashWorkflowSpec(workflowSpec);
	const taskId = taskIdFor(normalized, route);
	const { binding, job } = buildComputeBindingAndJob({
		pipelineId,
		route,
		hostAlias,
		executionMode,
		taskId,
		workflowSpec,
		workflowSpecSha256,
		outdir,
		remoteWorkDir,
		resources,
	});
	return { pipelineId, route, workflowSpec, binding, job, ...(hpc ? { hpc } : {}) };
}

export function preflightRnaseqExecution(input: string | RnaseqIntentInput): ComputePreflight {
	try {
		const plan = planRnaseqExecution(input);
		const warnings: string[] = [];
		if (plan.binding.executionMode === "fixture") {
			warnings.push("Fixture execution is a deterministic demo and is not a production scientific result.");
		}
		if (plan.hpc) {
			warnings.push(`HPC dry-run preflight: ${plan.hpc.dryRunCommand}`);
			if (plan.hpc.submitCommand)
				warnings.push(`HPC submit (${plan.hpc.scheduler}): ${plan.hpc.submitCommand}`);
		}
		return {
			ok: true,
			...plan,
			workflowSpecSha256: plan.binding.workflowSpecSha256,
			errors: [],
			warnings,
		};
	} catch (error) {
		return {
			ok: false,
			errors: [errorMessage(error)],
			warnings: [],
		};
	}
}
