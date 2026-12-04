import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { captureEvidence, type EvidenceCaptureResult } from "./capture.js";
import { EVIDENCE_DETAILS_VERSION } from "./index.readonly.js";

/** Tools registered by the full (write-capable) Pi extension entry. */
export const EVIDENCE_CAPTURE_TOOLS = ["evidence_capture"] as const;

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
		disclosure: { type: "string", enum: ["public", "restricted", "private"] },
	},
	required: ["analysisId", "runDir", "outputs"],
};

function result(details: EvidenceCaptureResult) {
	const versioned = { v: EVIDENCE_DETAILS_VERSION, ...details };
	return {
		content: [{ type: "text" as const, text: JSON.stringify(versioned, null, 2) }],
		details: versioned,
	};
}

const captureTool: ToolDefinition = {
	name: "evidence_capture",
	label: "Evidence · capture",
	description:
		"Hash verified analysis outputs inside the trusted workspace, validate the manifest and capsule, and atomically write evidence-manifest.json and evidence-capsule.json.",
	annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
	namespace: {
		name: "domain.writing-review",
		description:
			"Writing and review evidence capture: hashes verified outputs and writes validated manifests and capsules.",
	},
	exposure: "deferred",
	parameters: captureParameters,
	async execute(_id, params, _signal, _update, ctx) {
		const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : process.cwd();
		return result(await captureEvidence(params, cwd));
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
	pi.events?.on?.(EVIDENCE_CAPTURE_TOPIC, handleCaptureEvent);
}

export default registerPiEvidenceCapture;
