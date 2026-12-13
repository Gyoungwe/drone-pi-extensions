import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { STUDIO_NAMESPACE, type StudioImportDetails } from "./contracts.js";
import {
	type DistillSkillDetails,
	type DistillSkillOptions,
	formatDistillSummary,
	MAX_DISTILLED_DESCRIPTION_CHARS,
	runStudioDistillSkill,
} from "./distill-skill.js";
import { formatImportSummary, runStudioImport, type StudioImportOptions } from "./import.js";

const studioImportParams = Type.Object(
	{
		mode: Type.Union([Type.Literal("preview"), Type.Literal("apply")], {
			description: "Two-stage workflow: preview first (read-only), then apply with expectedSha256.",
		}),
		sourceKind: Type.Union([Type.Literal("skill"), Type.Literal("script-wrapper")], {
			description: "Import an external/local SKILL.md or generate a thin Pi extension wrapper for a script.",
		}),
		source: Type.String({
			minLength: 1,
			maxLength: 1024,
			description:
				"For skill: owner/repo@skill, GitHub blob/tree URL, https://.../SKILL.md, or local dir. For script-wrapper: workspace-relative or absolute path to .py/.R/.sh.",
		}),
		scope: Type.Optional(
			Type.Union([Type.Literal("project"), Type.Literal("user")], {
				description: "Install scope for skills: project (<cwd>/.pi/skills) or user (<agentDir>/skills).",
			}),
		),
		name: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 64,
				description: "Optional override slug for script-wrapper extension file name.",
			}),
		),
		cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
		expectedSha256: Type.Optional(
			Type.String({
				minLength: 64,
				maxLength: 64,
				description: "Required in apply mode; must strictly match the preview SHA-256.",
			}),
		),
		approvalToken: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 128,
				description: "Host-injected non-interactive test token when ctx.hasUI is false.",
			}),
		),
		overwrite: Type.Optional(
			Type.Boolean({
				description: "Allow replacing an existing installed skill directory in apply mode.",
			}),
		),
		bundle: Type.Optional(
			Type.Boolean({
				description: "Force full agentskills.io directory bundle resolution from remote GitHub repositories.",
			}),
		),
	},
	{ additionalProperties: false },
);

export function makeStudioImportTool(
	options: StudioImportOptions = {},
): ToolDefinition<typeof studioImportParams, StudioImportDetails> {
	return {
		name: "studio_import",
		label: "Preview and safely import a Skill or script wrapper",
		namespace: STUDIO_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		description:
			"Fail-closed two-stage importer for external/local Skills (owner/repo@skill, GitHub URL, HTTPS SKILL.md, local dir) and workspace script wrappers (.py/.R/.sh -> .pi/extensions/<name>.ts).（导入外部技能或脚本封装）",
		promptSnippet:
			"studio_import({mode: 'preview'|'apply', sourceKind: 'skill'|'script-wrapper', source, scope?, name?, expectedSha256?})",
		parameters: studioImportParams,
		execute: async (_id, input, _signal, _onUpdate, ctx): Promise<AgentToolResult<StudioImportDetails>> => {
			const details = await runStudioImport(
				{ ...input, cwd: input.cwd ?? ctx.cwd },
				{
					hasUI: ctx.hasUI,
					confirm: (title, message) => ctx.ui.confirm(title, message),
				},
				options,
			);
			return {
				content: [{ type: "text", text: formatImportSummary(details) }],
				details,
			};
		},
	};
}

const studioDistillParams = Type.Object(
	{
		slug: Type.String({
			minLength: 1,
			maxLength: 64,
			description: "Target skill directory slug under .agents/skills/<slug>/SKILL.md.",
		}),
		description: Type.String({
			minLength: 1,
			maxLength: MAX_DISTILLED_DESCRIPTION_CHARS,
			description: `Compact skill description (strictly <= ${MAX_DISTILLED_DESCRIPTION_CHARS} characters).`,
		}),
		capsuleSha256: Type.String({
			minLength: 64,
			maxLength: 64,
			description: "64-hex SHA-256 of the replay-verified evidence capsule.",
		}),
		capsulePath: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 1024,
				description:
					"Optional workspace-relative path to the pi-evidence capsule JSON file (defaults to searching workspace for evidence-capsule.json matching capsuleSha256).",
			}),
		),
		replayVerified: Type.Boolean({
			description: "Must be true; unverified trajectories are rejected fail-closed.",
		}),
		reviewVerdict: Type.Union([Type.Literal("pass"), Type.Literal("fail"), Type.Literal("needs-revision")], {
			description: 'Must be "pass"; non-passing trajectories are rejected fail-closed.',
		}),
		steps: Type.Array(Type.String({ minLength: 1, maxLength: 300 }), {
			minItems: 1,
			maxItems: 15,
			description: "Verified analysis steps to distill into compact SOP instructions.",
		}),
		environmentDeps: Type.Optional(
			Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 20 }),
		),
		qcAssertions: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 20 })),
		cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
	},
	{ additionalProperties: false },
);

export function makeStudioDistillSkillTool(
	options: DistillSkillOptions = {},
): ToolDefinition<typeof studioDistillParams, DistillSkillDetails> {
	return {
		name: "studio_distill_skill",
		label: "Distill a replay-verified trajectory into a compact Skill",
		namespace: STUDIO_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		description:
			"Fail-closed skill distillation flywheel: requires replayVerified===true, reviewVerdict==='pass', valid 64-hex capsuleSha256, user confirmation, and description<=350 chars before writing .agents/skills/<slug>/SKILL.md and running static verification.（将复现流程提炼为科研技能）",
		promptSnippet:
			"studio_distill_skill({slug, description, capsuleSha256, replayVerified, reviewVerdict, steps, environmentDeps?, qcAssertions?})",
		parameters: studioDistillParams,
		execute: async (_id, input, _signal, _onUpdate, ctx): Promise<AgentToolResult<DistillSkillDetails>> => {
			const trustChecker = (ctx as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted;
			if (typeof trustChecker === "function" && !trustChecker()) {
				throw new Error("Please trust this project before distilling a skill into the workspace");
			}
			const details = await runStudioDistillSkill(
				{ ...input, cwd: input.cwd ?? ctx.cwd },
				{
					hasUI: ctx.hasUI,
					confirm: (title, message) => ctx.ui.confirm(title, message),
				},
				options,
			);
			return {
				content: [{ type: "text", text: formatDistillSummary(details) }],
				details,
			};
		},
	};
}
