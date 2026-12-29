import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { captureEvidence, type EvidenceCaptureResult } from "./capture.js";
import { type FreezeAnalysisPlanResult, freezeAnalysisPlanToWorkspace } from "./freeze-plan.js";
import { EVIDENCE_DETAILS_VERSION } from "./index.readonly.js";
import { PLAN_FREEZE_BRIDGE_TOPIC, registerPlanFreezeBridge } from "./plan-freeze-bridge.js";

export { PLAN_FREEZE_BRIDGE_TOPIC };

/** Tools registered by the full (write-capable) Pi extension entry. */
export const EVIDENCE_CAPTURE_TOOLS = ["evidence_capture", "evidence_freeze_plan"] as const;

/** Versioned `pi.events` topic for cross-extension evidence capture bridging. */
export const EVIDENCE_CAPTURE_TOPIC = "pi-evidence:capture/v1";

interface EvidenceCaptureEventPayload {
	readonly v?: unknown;
	readonly input?: unknown;
	readonly cwd?: unknown;
	readonly claim?: () => boolean;
	readonly reply?: (result: Promise<EvidenceCaptureResult>) => void;
}

const captureParameters = {
	type: "object",
	properties: {
		analysisId: { type: "string", minLength: 1, maxLength: 128 },
		runDir: { type: "string", minLength: 1, maxLength: 1024 },
		outputs: {
			type: "array",
			minItems: 1,
			items: {
				type: "object",
				properties: {
					path: { type: "string", minLength: 1, maxLength: 1024 },
					role: { type: "string", enum: ["input", "output", "code", "environment", "review"] },
					mediaType: { type: "string" },
					label: { type: "string" },
				},
				required: ["path"],
			},
		},
		executionReceipt: { type: "object" },
		environmentFingerprint: { type: "string", minLength: 1, maxLength: 512 },
		analysisPlan: { type: "object" },
		planSha256: { type: "string", minLength: 64, maxLength: 64 },
		frozenPlanPath: { type: "string", minLength: 1, maxLength: 1024 },
		hypothesisId: { type: "string", minLength: 1, maxLength: 128 },
		literatureRefs: {
			type: "array",
			items: {
				type: "object",
				properties: {
					doi: { type: "string" },
					pmid: { type: "string" },
					excerptSha256: { type: "string" },
					passageQuote: { type: "string" },
					section: { type: "string" },
				},
			},
		},
		disclosure: { type: "string", enum: ["public", "restricted", "private"] },
	},
	required: ["analysisId", "runDir", "outputs"],
};

const freezePlanParameters = {
	type: "object",
	properties: {
		runDir: { type: "string", minLength: 1, maxLength: 1024 },
		outputPath: { type: "string", minLength: 1, maxLength: 1024 },
		preview: { type: "boolean" },
		plan: {
			type: "object",
			properties: {
				studyId: { type: "string", minLength: 1, maxLength: 128 },
				hypothesisId: { type: "string", minLength: 1, maxLength: 128 },
				planVersion: { type: "integer", minimum: 1 },
				methodId: { type: "string", minLength: 1, maxLength: 128 },
				inputDigests: {
					type: "object",
					additionalProperties: { type: "string", minLength: 64, maxLength: 64 },
				},
				groups: { type: "array", minItems: 1, items: { type: "string" } },
				sampleSizePerGroup: { oneOf: [{ type: "integer", minimum: 1 }, { type: "object" }] },
				powerEstimate: { type: "number" },
				batchCovariates: { type: "array", items: { type: "string" } },
				controls: { type: "array", items: { type: "string" } },
				statisticalTests: { type: "array", minItems: 1, items: { type: "string" } },
				multipleTestingCorrection: { type: "string", minLength: 1, maxLength: 128 },
				acceptanceCriteria: { type: "array", minItems: 1, items: { type: "string" } },
				frozenAt: { type: "string" },
			},
			required: [
				"studyId",
				"hypothesisId",
				"groups",
				"sampleSizePerGroup",
				"statisticalTests",
				"multipleTestingCorrection",
				"acceptanceCriteria",
			],
		},
	},
	required: ["plan"],
};

function result(details: EvidenceCaptureResult | FreezeAnalysisPlanResult) {
	const versioned = { v: EVIDENCE_DETAILS_VERSION, ...details };
	return {
		content: [{ type: "text" as const, text: JSON.stringify(versioned, null, 2) }],
		details: versioned,
	};
}

function assertTrustedWorkspace(ctx: unknown): string {
	const record = ctx as { cwd?: unknown; isProjectTrusted?: unknown } | undefined;
	if (typeof record?.isProjectTrusted === "function" && !record.isProjectTrusted()) {
		throw new Error("Please trust this project before writing evidence artifacts to the workspace");
	}
	return typeof record?.cwd === "string" && record.cwd.trim() ? record.cwd : process.cwd();
}

const captureTool: ToolDefinition = {
	name: "evidence_capture",
	label: "Evidence · capture",
	description:
		"Hash verified analysis outputs inside the trusted workspace, persist optional executionReceipt, validate the manifest and capsule, and atomically write evidence-manifest.json, evidence-checkpoint.json, and evidence-capsule.json.（捕获分析证据与胶囊）",
	annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
	namespace: {
		name: "domain.writing-review",
		description:
			"Writing and review evidence capture: hashes verified outputs and writes validated manifests and capsules (证据捕获/复现核验/统计分析计划).",
		aliases: ["evidence", "replay"],
	},
	exposure: "deferred",
	parameters: captureParameters,
	async execute(_id, params, _signal, _update, ctx) {
		return result(await captureEvidence(params, assertTrustedWorkspace(ctx)));
	},
};

const freezePlanTool: ToolDefinition = {
	name: "evidence_freeze_plan",
	label: "Evidence · freeze analysis plan",
	description:
		"Validate a bio study & statistical analysis plan, compute its deterministic SHA-256 freeze digest, and atomically write and verify analysis-plan.json inside the trusted workspace.（冻结统计分析计划）",
	annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
	namespace: {
		name: "domain.research-planning",
		description:
			"Research planning and preregistration: freezes bio study & statistical analysis plans before heavy compute runs (研究规划/预注册/冻结分析计划).",
		aliases: ["research-planning", "plan", "evidence"],
	},
	exposure: "deferred",
	parameters: freezePlanParameters,
	async execute(_id, params, _signal, _update, ctx) {
		return result(await freezeAnalysisPlanToWorkspace(params, assertTrustedWorkspace(ctx)));
	},
};

function handleCaptureEvent(raw: unknown): void {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
	const payload = raw as EvidenceCaptureEventPayload;
	if (payload.v !== 1 || typeof payload.reply !== "function") return;
	if (typeof payload.claim === "function" && !payload.claim()) return;
	const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : process.cwd();
	payload.reply(captureEvidence(payload.input, cwd));
}

export function registerPiEvidenceCapture(pi: ExtensionAPI): void {
	pi.registerTool(captureTool);
	pi.registerTool(freezePlanTool);
	pi.events?.on?.(EVIDENCE_CAPTURE_TOPIC, handleCaptureEvent);
	registerPlanFreezeBridge(pi);
}

export default registerPiEvidenceCapture;
