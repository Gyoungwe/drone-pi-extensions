import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { validateAnalysisEvidencePlan } from "./analysis-plan.js";
import { validateArtifactManifest } from "./artifacts.js";
import { validateCapsuleImport } from "./capsule.js";
import { verifyReplay } from "./replay.js";
import { isFrozenAnalysisPlanInput, validateFrozenAnalysisPlan } from "./study-plan.js";

/**
 * Pi extension entry (`pi.extensions`). Every tool only validates its call parameters, so
 * the package ships just this read-only entry (docs/PI-EXTENSION-CONVENTIONS.md §5).
 * Bytes, persistence and execution stay with the caller.
 */
export const EVIDENCE_TOOLS = [
	"evidence_validate_analysis_plan",
	"evidence_validate_manifest",
	"evidence_validate_capsule",
	"evidence_verify_replay",
] as const;

/** `details` contract version (README "Tool results"). */
export const EVIDENCE_DETAILS_VERSION = 1;

const shared = {
	annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
	namespace: {
		name: "domain.writing-review",
		description:
			"Writing and review evidence validation: manifests, analysis handoffs, capsules and replay proofs; never writes.",
	},
	exposure: "deferred",
} as const satisfies Partial<ToolDefinition>;

function result(details: object) {
	const versioned = { v: EVIDENCE_DETAILS_VERSION, ...details };
	return {
		content: [{ type: "text" as const, text: JSON.stringify(versioned, null, 2) }],
		details: versioned,
	};
}

function readObject(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

const tools: readonly ToolDefinition[] = [
	{
		...shared,
		name: "evidence_validate_analysis_plan",
		label: "Evidence · validate analysis plan",
		description:
			"Validate a read-only analysis handoff or verify a frozen bio study analysis-plan.json SHA-256 integrity without execution or persistence.",
		parameters: {
			type: "object",
			properties: {
				plan: { type: "object" },
				expectedPlanSha256: { type: "string" },
			},
			required: ["plan"],
		},
		async execute(_id, params) {
			const input = readObject(params, "params");
			if (isFrozenAnalysisPlanInput(input.plan)) {
				const expected =
					input.expectedPlanSha256 === undefined ? undefined : String(input.expectedPlanSha256);
				const frozen = validateFrozenAnalysisPlan(input.plan, expected);
				return result({
					valid: true,
					kind: "frozen-study-plan",
					planSha256: frozen.planSha256,
					plan: frozen,
				});
			}
			return result({ valid: true, plan: validateAnalysisEvidencePlan(input.plan) });
		},
	},
	{
		...shared,
		name: "evidence_validate_manifest",
		label: "Evidence · validate manifest",
		description: "Validate content-addressed artifact metadata without reading files or writing state.",
		parameters: { type: "object", properties: { manifest: { type: "object" } }, required: ["manifest"] },
		async execute(_id, params) {
			const input = readObject(params, "params");
			const checked = validateArtifactManifest(input.manifest as never, { requireIdentity: true });
			const { valid, errors, entries, totalBytes } = checked;
			return result({ valid, errors, entries, totalBytes, verifications: [...checked] });
		},
	},
	{
		...shared,
		name: "evidence_validate_capsule",
		label: "Evidence · validate capsule",
		description:
			"Validate an imported evidence capsule, omission list and every blob digest without importing it.",
		parameters: {
			type: "object",
			properties: { capsule: { type: "object" }, serialized: { type: "string" } },
		},
		async execute(_id, params) {
			const input = readObject(params, "params");
			const checkpoint = validateCapsuleImport(
				input.serialized !== undefined ? String(input.serialized) : (input.capsule as never),
			);
			return result({ valid: true, checkpointId: checkpoint.id, analysisId: checkpoint.analysis.id });
		},
	},
	{
		...shared,
		name: "evidence_verify_replay",
		label: "Evidence · verify replay",
		description:
			"Compare caller-provided output metadata and environment fingerprint with a frozen checkpoint.",
		parameters: {
			type: "object",
			properties: {
				checkpoint: { type: "object" },
				environmentFingerprint: { type: "string" },
				outputs: { type: "array" },
			},
			required: ["checkpoint", "outputs"],
		},
		async execute(_id, params) {
			const input = readObject(params, "params");
			return result(
				verifyReplay(input.checkpoint as never, {
					environmentFingerprint:
						input.environmentFingerprint === undefined ? undefined : String(input.environmentFingerprint),
					outputs: Array.isArray(input.outputs) ? (input.outputs as never) : [],
				}),
			);
		},
	},
];

export function registerPiEvidence(pi: ExtensionAPI): void {
	for (const tool of tools) pi.registerTool(tool);
}

export default registerPiEvidence;
