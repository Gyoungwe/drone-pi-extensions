import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	validateAnalysisPlanFromInput,
	validateCapsuleFromInput,
	validateManifestFromInput,
	verifyReplayFromInput,
} from "./file-validators.js";

/**
 * Read-only Pi extension entry (`pi.extensions`). Tools validate inline JSON inputs or
 * read workspace evidence files inside the trusted working directory without writing state.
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
			"Writing and review evidence validation: manifests, analysis handoffs, capsules and replay proofs; never writes (证据校验/复现核验/统计分析计划).",
		aliases: ["evidence", "replay"],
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

function resolveCwd(ctx: unknown): string {
	const record = ctx as { cwd?: unknown } | undefined;
	return typeof record?.cwd === "string" && record.cwd.trim() ? record.cwd : process.cwd();
}

function isCompleteReplayOutput(item: unknown): boolean {
	if (!item || typeof item !== "object" || Array.isArray(item)) return false;
	const rec = item as Record<string, unknown>;
	return typeof rec.sha256 === "string" && typeof rec.bytes === "number";
}

function untrustedWorkspaceReadResult(
	input: Record<string, unknown>,
	pathKeys: readonly string[],
	ctx: unknown,
	needsDiskAccess = false,
) {
	const hasPathInput =
		needsDiskAccess || pathKeys.some((key) => typeof input[key] === "string" && input[key].trim().length > 0);
	if (!hasPathInput) return null;
	const record = ctx as { isProjectTrusted?: unknown } | undefined;
	if (typeof record?.isProjectTrusted === "function" && !record.isProjectTrusted()) {
		return result({
			ok: false,
			untrustedWorkspace: true,
			code: "WORKSPACE_UNTRUSTED",
			guidance:
				"This workspace is not trusted yet. Trust this workspace in your host UI to read and validate workspace evidence files.",
		});
	}
	return null;
}

const tools: readonly ToolDefinition[] = [
	{
		...shared,
		name: "evidence_validate_analysis_plan",
		label: "Evidence · validate analysis plan",
		description:
			"Validate an inline analysis plan or read analysis-plan.json from a trusted workspace path, returning SHA-256 digests without execution or writes.（校验统计分析计划）",
		parameters: {
			type: "object",
			properties: {
				plan: { type: "object" },
				planPath: { type: "string", minLength: 1, maxLength: 1024 },
				expectedPlanSha256: { type: "string" },
			},
		},
		async execute(_id, params, _signal, _update, ctx) {
			const input = readObject(params, "params");
			const blocked = untrustedWorkspaceReadResult(input, ["planPath"], ctx);
			if (blocked) return blocked;
			return result(await validateAnalysisPlanFromInput(input, resolveCwd(ctx)));
		},
	},
	{
		...shared,
		name: "evidence_validate_manifest",
		label: "Evidence · validate manifest",
		description:
			"Validate content-addressed artifact metadata and optionally verify real on-disk file bytes and SHA-256 digests inside the trusted workspace.（核验产物清单与哈希）",
		parameters: {
			type: "object",
			properties: {
				manifest: { type: "object" },
				manifestPath: { type: "string", minLength: 1, maxLength: 1024 },
				runDir: { type: "string", minLength: 1, maxLength: 1024 },
				verifyDiskFiles: { type: "boolean" },
			},
		},
		async execute(_id, params, _signal, _update, ctx) {
			const input = readObject(params, "params");
			const blocked = untrustedWorkspaceReadResult(
				input,
				["manifestPath", "runDir"],
				ctx,
				input.verifyDiskFiles === true,
			);
			if (blocked) return blocked;
			return result(await validateManifestFromInput(input, resolveCwd(ctx)));
		},
	},
	{
		...shared,
		name: "evidence_validate_capsule",
		label: "Evidence · validate capsule",
		description:
			"Validate an inline, serialized, or workspace-file evidence capsule (up to 64 MiB), checking checkpoint hashes and every decoded blob SHA-256.（校验分析证据胶囊）",
		parameters: {
			type: "object",
			properties: {
				capsule: { type: "object" },
				serialized: { type: "string" },
				capsulePath: { type: "string", minLength: 1, maxLength: 1024 },
			},
		},
		async execute(_id, params, _signal, _update, ctx) {
			const input = readObject(params, "params");
			const blocked = untrustedWorkspaceReadResult(input, ["capsulePath"], ctx);
			if (blocked) return blocked;
			return result(await validateCapsuleFromInput(input, resolveCwd(ctx)));
		},
	},
	{
		...shared,
		name: "evidence_verify_replay",
		label: "Evidence · verify replay",
		description:
			"Compare caller-provided output metadata or real on-disk replayDir output bytes and environment fingerprint against a frozen checkpoint or checkpointPath.（分析结果复现核验与检查点比对）",
		parameters: {
			type: "object",
			properties: {
				checkpoint: { type: "object" },
				checkpointPath: { type: "string", minLength: 1, maxLength: 1024 },
				replayDir: { type: "string", minLength: 1, maxLength: 1024 },
				environmentFingerprint: { type: "string" },
				outputs: { type: "array" },
			},
		},
		async execute(_id, params, _signal, _update, ctx) {
			const input = readObject(params, "params");
			const hasPartialOutput =
				Array.isArray(input.outputs) && input.outputs.some((item) => !isCompleteReplayOutput(item));
			const blocked = untrustedWorkspaceReadResult(
				input,
				["checkpointPath", "replayDir"],
				ctx,
				hasPartialOutput,
			);
			if (blocked) return blocked;
			return result(await verifyReplayFromInput(input, resolveCwd(ctx)));
		},
	},
];

export function registerPiEvidence(pi: ExtensionAPI): void {
	for (const tool of tools) pi.registerTool(tool);
}

export default registerPiEvidence;
