import { createHash } from "node:crypto";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import type { ExecutionRoute, ResourceRequest } from "../contracts.js";
import {
	type ComputeTaskBinding,
	createRnaseqWorkflowSpec,
	hashWorkflowSpec,
	RNASEQ_PIPELINE,
	RNASEQ_REVISION,
	RNASEQ_TEST_PROFILE,
	type RnaseqExecutionPlan,
	type RnaseqIntentInput,
	type RnaseqJobSpec,
	type RnaseqPreflight,
} from "./catalog.js";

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
	if (value.length < 1 || value.length > maxLength || !/^[A-Za-z0-9_.-]+$/u.test(value))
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

/** Build and validate the declarative bulk RNA-seq plan without executing any SSH or compute job. */
export function planRnaseqExecution(input: string | RnaseqIntentInput): RnaseqExecutionPlan {
	const normalized: RnaseqIntentInput = typeof input === "string" ? { intent: input } : input;
	const route = routeRnaseqIntent(normalized);
	if (!route) throw new Error("Intent is not a supported bulk RNA-seq execution request");
	const executionMode = normalized.executionMode ?? "production";
	if (executionMode !== "fixture" && executionMode !== "production")
		throw new Error("Invalid RNA-seq execution mode");
	if (executionMode === "production" && !normalized.hostAlias)
		throw new Error("Production RNA-seq execution requires a registered host alias");
	const hostAlias = safeIdentifier(normalized.hostAlias ?? FIXTURE_HOST, "compute host alias");
	const resources = safeResources(normalized.resources);
	const { remoteWorkDir, outdir } = resolveRnaseqPaths(normalized, route, executionMode);
	const workflowSpec = createRnaseqWorkflowSpec({
		samplesheet: route.samplesheet,
		profile: route.profile,
		...(route.genome ? { genome: route.genome } : {}),
		...(route.strandedness ? { strandedness: route.strandedness } : {}),
		...(outdir ? { outdir } : {}),
	});
	const workflowSpecSha256 = hashWorkflowSpec(workflowSpec);
	const taskId = taskIdFor(normalized, route);
	const idempotencyKey = `execution:${taskId}:${workflowSpecSha256.slice(0, 16)}`;
	const binding: ComputeTaskBinding = {
		version: 1,
		taskId,
		routeId: route.routeId,
		workflowId: "rnaseq",
		pipeline: route.pipeline,
		hostAlias,
		workflowSpecSha256,
		samplesheet: route.samplesheet,
		...(outdir ? { outdir } : {}),
		...(remoteWorkDir ? { remoteWorkDir } : {}),
		revision: RNASEQ_REVISION,
		profile: route.profile,
		executionMode,
		idempotencyKey,
	};
	const job: RnaseqJobSpec = {
		jobId: taskId,
		idempotencyKey,
		hostAlias,
		workflow: {
			name: RNASEQ_PIPELINE,
			version: RNASEQ_REVISION,
			source: "nf-core",
			specHash: workflowSpecSha256,
			profile: route.profile,
			parameters: workflowSpec.parameters,
		},
		...(remoteWorkDir ? { remoteWorkDir } : {}),
		...(resources ? { resources } : {}),
		remoteRead: [route.samplesheet],
		...(outdir ? { remoteWrite: [outdir] } : {}),
		...(executionMode === "fixture"
			? { outputs: ["results/multiqc_report.html", "results/counts.tsv"] }
			: {}),
	};
	return { route, workflowSpec, binding, job };
}

export function preflightRnaseqExecution(input: string | RnaseqIntentInput): RnaseqPreflight {
	try {
		const plan = planRnaseqExecution(input);
		const warnings =
			plan.binding.executionMode === "fixture"
				? ["Fixture execution is a deterministic demo and is not a production scientific result."]
				: [];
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
