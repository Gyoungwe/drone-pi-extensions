import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
	type AnalysisAdapter,
	type AnalysisScientificPlan,
	createAnalysisContext,
} from "./analysis-contract.js";
import {
	assertTrustedInputPath,
	buildBulkRnaseqScript,
	CORE_DE_COLUMNS,
	parseAnalysisRunParams,
	resolveTrustedRunDir,
	validateDifferentialResults,
} from "./analysis-run-helpers.js";
import { createAnalysisEvidencePlan } from "./evidence-plan.js";
import { type FrozenPlanBindingResult, verifyFrozenPlanBinding } from "./frozen-plan-binding.js";
import type { AnalysisAdapterRegistry } from "./registry.js";

const DISCOVERY_EXECUTE_TOOL = "discovery_execute_kernel";
const EVIDENCE_CAPTURE_TOOL = "evidence_capture";
const EVIDENCE_CAPTURE_TOPIC = "pi-evidence:capture/v1";

function hasCallableTool(pi: ExtensionAPI, ctx: ExtensionToolContext | undefined, name: string): boolean {
	const fromPi = pi.getAllTools?.() ?? [];
	if (fromPi.some((tool) => tool.name === name)) return true;
	const fromCtx = ctx?.tools ?? [];
	return fromCtx.some((tool) => tool.name === name);
}

function sanitizeSessionId(id: string): string {
	const clean = id.replaceAll(/[^a-zA-Z0-9._-]+/g, "-").replaceAll(/^-+|-+$/g, "");
	return (clean || "analysis-run").slice(0, 128);
}

function extractOutcomeText(outcome: {
	readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
}): string {
	const first = outcome.result?.content?.find((item) => typeof item.text === "string");
	return first?.text ?? "Tool execution failed";
}

function extractEnvironmentFingerprint(
	explicit: string | undefined,
	executionDetails: unknown,
): string | undefined {
	if (explicit) return explicit;
	if (executionDetails && typeof executionDetails === "object" && !Array.isArray(executionDetails)) {
		const record = executionDetails as Record<string, unknown>;
		for (const key of ["environmentFingerprint", "image", "RVersion", "runtime"]) {
			const value = record[key];
			if (typeof value === "string" && value.trim()) return value.trim();
		}
	}
	return undefined;
}

async function captureViaEventBridge(
	pi: ExtensionAPI,
	input: Record<string, unknown>,
	cwd: string,
): Promise<Record<string, unknown> | undefined> {
	if (typeof pi.events?.emit !== "function") return undefined;
	let claimed = false;
	let replyPromise: Promise<unknown> | undefined;
	pi.events.emit(EVIDENCE_CAPTURE_TOPIC, {
		v: 1,
		input,
		cwd,
		claim: () => {
			if (claimed) return false;
			claimed = true;
			return true;
		},
		reply: (promise: Promise<unknown>) => {
			replyPromise = promise;
		},
	});
	if (!replyPromise) return undefined;
	const captured = await replyPromise;
	return { status: "captured", via: "event", ...(captured as Record<string, unknown>) };
}

async function captureEvidenceForRun(
	pi: ExtensionAPI,
	ctx: ExtensionToolContext,
	captureInput: Record<string, unknown>,
	signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
	if (hasCallableTool(pi, ctx, EVIDENCE_CAPTURE_TOOL) && typeof ctx.executeTool === "function") {
		const outcome = await ctx.executeTool(EVIDENCE_CAPTURE_TOOL, captureInput, { signal });
		if (outcome.isError) {
			return {
				status: "failed",
				via: "tool",
				error: extractOutcomeText(outcome),
				details: outcome.result?.details,
			};
		}
		return {
			status: "captured",
			via: "tool",
			...((outcome.result?.details as Record<string, unknown> | undefined) ?? {}),
		};
	}
	const bridged = await captureViaEventBridge(pi, captureInput, ctx.cwd);
	if (bridged) return bridged;
	return {
		status: "skipped",
		reason: "evidence-capture-unavailable",
		message:
			"Install and load @gyoungwe/pi-evidence to capture evidence-manifest.json and evidence-capsule.json.",
	};
}

function buildMethodology(
	workflow: { readonly id: string; readonly version: string } | undefined,
	method: { readonly id: string; readonly version: string },
	params: ReturnType<typeof parseAnalysisRunParams>,
	environmentFingerprint: string | undefined,
	inferentialClaimsAllowed: boolean,
): Record<string, unknown> {
	return {
		...(workflow ? { workflow } : {}),
		method,
		mode: params.mode,
		contrast: params.contrast,
		inputs: params.inputs,
		...(params.host ? { host: params.host } : {}),
		...(environmentFingerprint ? { environment: environmentFingerprint } : {}),
		inferentialClaimsAllowed,
	};
}

async function delegateKernelExecution(
	pi: ExtensionAPI,
	ctx: ExtensionToolContext,
	params: ReturnType<typeof parseAnalysisRunParams>,
	relativeRunDir: string,
	adapter: { readonly identity: unknown; readonly contract: { readonly workflow?: unknown } },
	scientificPlan: AnalysisScientificPlan | undefined,
	signal: AbortSignal | undefined,
): Promise<
	| { readonly ok: true; readonly sessionId: string; readonly receipt: Record<string, unknown> | undefined }
	| { readonly ok: false; readonly response: Record<string, unknown> }
> {
	if (!hasCallableTool(pi, ctx, DISCOVERY_EXECUTE_TOOL) || typeof ctx.executeTool !== "function") {
		return {
			ok: false,
			response: {
				status: "blocked",
				reason: "discovery-kernel-unavailable",
				message:
					"Install and load @gyoungwe/pi-discovery to provide discovery_execute_kernel. Configure a cached container image or harness compute tool; analysis_run never runs analysis scripts via direct child_process.",
				guidance: {
					requiredTool: DISCOVERY_EXECUTE_TOOL,
					package: "@gyoungwe/pi-discovery",
					adapter: adapter.identity,
					workflow: adapter.contract.workflow,
				},
			},
		};
	}
	const sessionId = params.kernelSessionId ?? sanitizeSessionId(`analysis-${params.id}`);
	const script = buildBulkRnaseqScript(params, relativeRunDir, scientificPlan);
	const kernelOutcome = await ctx.executeTool(
		DISCOVERY_EXECUTE_TOOL,
		{ sessionId, code: script },
		{ signal },
	);
	if (kernelOutcome.isError) {
		return {
			ok: false,
			response: {
				status: "failed",
				reason: "kernel-execution-failed",
				error: extractOutcomeText(kernelOutcome),
				execution: kernelOutcome.result?.details,
			},
		};
	}
	const receipt =
		kernelOutcome.result?.details && typeof kernelOutcome.result.details === "object"
			? (kernelOutcome.result.details as Record<string, unknown>)
			: undefined;
	return { ok: true, sessionId, receipt };
}

function buildEvidenceCaptureInput(
	context: ReturnType<typeof createAnalysisContext>,
	plan: ReturnType<AnalysisAdapter["buildPlan"]>,
	relativeRunDir: string,
	receipt: Record<string, unknown> | undefined,
	environmentFingerprint: string | undefined,
	planBinding: FrozenPlanBindingResult,
): Record<string, unknown> {
	return {
		analysisId: context.id,
		runDir: relativeRunDir,
		outputs: [
			{
				path: "differential-results.tsv",
				role: "output",
				mediaType: "text/tab-separated-values",
				label: "Differential expression results",
			},
		],
		...(receipt ? { executionReceipt: receipt } : {}),
		...(environmentFingerprint ? { environmentFingerprint } : {}),
		analysisPlan: createAnalysisEvidencePlan(context, plan),
		...(planBinding.bound && planBinding.frozenPlanPath
			? { frozenPlanPath: planBinding.frozenPlanPath }
			: {}),
		...(planBinding.bound && planBinding.planSha256 ? { planSha256: planBinding.planSha256 } : {}),
		...(planBinding.bound && planBinding.hypothesisId ? { hypothesisId: planBinding.hypothesisId } : {}),
	};
}

async function finalizeAnalysisRun(
	pi: ExtensionAPI,
	ctx: ExtensionToolContext,
	adapter: AnalysisAdapter,
	context: ReturnType<typeof createAnalysisContext>,
	plan: ReturnType<AnalysisAdapter["buildPlan"]>,
	params: ReturnType<typeof parseAnalysisRunParams>,
	relativeRunDir: string,
	delegated: { sessionId: string; receipt?: Record<string, unknown> },
	validation: Awaited<ReturnType<typeof validateDifferentialResults>>,
	planBinding: FrozenPlanBindingResult,
	signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
	const environmentFingerprint = extractEnvironmentFingerprint(params.environment, delegated.receipt);
	const captureInput = buildEvidenceCaptureInput(
		context,
		plan,
		relativeRunDir,
		delegated.receipt,
		environmentFingerprint,
		planBinding,
	);
	const evidence = await captureEvidenceForRun(pi, ctx, captureInput, signal);
	return {
		status: "completed",
		executionMode: planBinding.executionMode,
		preregistered: planBinding.preregistered,
		...(planBinding.label ? { exploratoryLabel: planBinding.label } : {}),
		planBinding,
		adapter: adapter.identity,
		method: plan.method,
		workflow: adapter.contract.workflow,
		runDir: relativeRunDir,
		outputs: [{ path: validation.path, bytes: validation.bytes, sha256: validation.sha256 }],
		validation: { ...validation, coreColumns: [...CORE_DE_COLUMNS] },
		methodology: buildMethodology(
			adapter.contract.workflow,
			plan.method,
			params,
			environmentFingerprint,
			plan.assessment.inferentialClaimsAllowed && planBinding.preregistered,
		),
		execution: { sessionId: delegated.sessionId, receipt: delegated.receipt },
		evidence,
	};
}

function unsupportedAdapterResponse(adapter: AnalysisAdapter): Record<string, unknown> {
	const adapterId = `${adapter.identity.id}@${adapter.identity.version}`;
	return {
		status: "blocked",
		reason: "unsupported-adapter",
		adapter: adapter.identity,
		supportedRunAdapters: ["bulk-rnaseq@1.1.0"],
		message: `analysis_run currently supports bulk-rnaseq@1.1.0 only. Registered adapter ${adapterId} supports analysis_assess_readiness, analysis_validate_artifacts, and analysis_review_results, but does not expose a direct analysis_run execution script.`,
	};
}

/**
 * Execute the 4-step readiness-gated analysis loop:
 * 1) readiness gate, 2) trust + discovery_execute_kernel delegation,
 * 3) requiredOutputs validation, 4) evidence_capture.
 */
function blockedResponse(reason: string, extra: Record<string, unknown>): Record<string, unknown> {
	return { status: "blocked", reason, ...extra };
}

export async function executeAnalysisRun(
	pi: ExtensionAPI,
	registry: AnalysisAdapterRegistry,
	rawParams: unknown,
	signal: AbortSignal | undefined,
	ctx: ExtensionToolContext | undefined,
): Promise<Record<string, unknown>> {
	const params = parseAnalysisRunParams(rawParams);
	const adapter = registry.resolve(params.assay, params.adapter);
	if (adapter.identity.id !== "bulk-rnaseq" || adapter.identity.version !== "1.1.0") {
		return unsupportedAdapterResponse(adapter);
	}
	const context = createAnalysisContext({
		id: params.id,
		question: params.question,
		assay: params.assay,
		mode: params.mode,
		adapter: adapter.identity,
	});
	const plan = adapter.buildPlan(context, params.spec, params.evidence);
	if (!plan.assessment.ok) {
		return blockedResponse("readiness-failed", {
			adapter: adapter.identity,
			method: plan.method,
			assessment: plan.assessment,
		});
	}
	if (ctx?.isProjectTrusted?.() !== true) {
		return blockedResponse("untrusted-project", {
			message: "Trust this project before running analysis_run.",
		});
	}
	const cwd = typeof ctx.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : process.cwd();
	const { trustedCwd, trustedRunDir, relativeRunDir } = await resolveTrustedRunDir(cwd, params.runDir);
	await assertTrustedInputPath(trustedCwd, params.inputs.countMatrix, "inputs.countMatrix");
	await assertTrustedInputPath(trustedCwd, params.inputs.sampleDesign, "inputs.sampleDesign");
	const planBinding = await verifyFrozenPlanBinding(trustedCwd, relativeRunDir, params, plan.method);
	const delegated = await delegateKernelExecution(
		pi,
		ctx,
		params,
		relativeRunDir,
		adapter,
		plan.scientificPlan,
		signal,
	);
	if (!delegated.ok) return delegated.response;
	const validation = await validateDifferentialResults(trustedRunDir);
	if (!validation.passed) {
		return blockedResponse("output-validation-failed", {
			adapter: adapter.identity,
			method: plan.method,
			runDir: relativeRunDir,
			validation,
			execution: delegated.receipt,
		});
	}
	return finalizeAnalysisRun(
		pi,
		ctx,
		adapter,
		context,
		plan,
		params,
		relativeRunDir,
		delegated,
		validation,
		planBinding,
		signal,
	);
}
