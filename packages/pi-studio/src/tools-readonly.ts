import type { AgentToolResult, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatStudioCheckSummary, runStudioCheck, type StudioCheckOptions } from "./check.js";
import {
	STUDIO_NAMESPACE,
	STUDIO_VERIFY_EXEC_TOPIC,
	type StudioCheckDetails,
	type StudioVerifyDetails,
	type StudioVerifyExecRequest,
	type StudioVerifyExecRunner,
	type VerifyCheckItem,
} from "./contracts.js";
import { formatVerifySummary, runStudioVerify } from "./verify.js";

const studioCheckParams = Type.Object(
	{
		query: Type.String({
			minLength: 1,
			maxLength: 500,
			description: "Capability need, tool idea, or keyword to check against installed tools and native APIs.",
		}),
		cwd: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 1024,
				description: "Project working directory to scan (.pi/skills, .pi/mcp.json).",
			}),
		),
		packagesToCheck: Type.Optional(
			Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
				maxItems: 50,
				description: "Optional npm package names to check for Node 22 / ES2024 native replacements.",
			}),
		),
	},
	{ additionalProperties: false },
);

const studioVerifyParams = Type.Object(
	{
		targetKind: Type.Union(
			[
				Type.Literal("skill"),
				Type.Literal("pi-extension"),
				Type.Literal("mcp"),
				Type.Literal("hook"),
				Type.Literal("web-ui"),
			],
			{ description: "Artifact kind to verify." },
		),
		path: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 1024,
				description: "File or directory path for skill, pi-extension, hook, or web-ui verification.",
			}),
		),
		mcp: Type.Optional(
			Type.Object(
				{
					command: Type.String({ maxLength: 512 }),
					args: Type.Optional(Type.Array(Type.String({ maxLength: 512 }), { maxItems: 64 })),
					env: Type.Optional(
						Type.Record(
							Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }),
							Type.String({ maxLength: 4096 }),
						),
					),
					cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
				},
				{ additionalProperties: false },
			),
		),
		cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
	},
	{ additionalProperties: false },
);

export function createEventsVerifyExecRunner(events: ExtensionAPI["events"]): StudioVerifyExecRunner {
	return {
		runCliLint: async (targetPath, cwd) => {
			let pending: Promise<VerifyCheckItem[]> | undefined;
			const req: StudioVerifyExecRequest = {
				v: 1,
				kind: "cli-lint",
				targetPath,
				cwd,
				reply: (res) => {
					pending = res;
				},
			};
			events.emit(STUDIO_VERIFY_EXEC_TOPIC, req);
			if (pending) return await pending;
			return [
				{ id: "ext-oxlint", status: "skipped", message: "Skipped in read-only mode (no subprocess runner)." },
				{ id: "ext-jscpd", status: "skipped", message: "Skipped in read-only mode (no subprocess runner)." },
			];
		},
		runLegacyScan: async (targetPath) => {
			let pending: Promise<VerifyCheckItem> | undefined;
			const req: StudioVerifyExecRequest = {
				v: 1,
				kind: "legacy-scan",
				targetPath,
				reply: (res) => {
					pending = res;
				},
			};
			events.emit(STUDIO_VERIFY_EXEC_TOPIC, req);
			if (pending) return await pending;
			return {
				id: "webui-legacy-scan",
				status: "skipped",
				message: "Skipped in read-only mode (no subprocess runner).",
			};
		},
		runMcpHandshake: async (mcp) => {
			let pending: Promise<VerifyCheckItem[]> | undefined;
			const req: StudioVerifyExecRequest = {
				v: 1,
				kind: "mcp-handshake",
				mcp,
				reply: (res) => {
					pending = res;
				},
			};
			events.emit(STUDIO_VERIFY_EXEC_TOPIC, req);
			if (pending) return await pending;
			return [
				{
					id: "mcp-initialize",
					status: "fail",
					message: "MCP stdio handshake requires full pi-studio entry (unavailable in read-only mode).",
				},
			];
		},
	};
}

export function makeStudioCheckTool(
	options: StudioCheckOptions = {},
): ToolDefinition<typeof studioCheckParams, StudioCheckDetails> {
	return {
		name: "studio_check",
		label: "Check installed capabilities and native replacements",
		namespace: STUDIO_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description:
			"Search-before-build preflight: scans local Pi skills, MCP configs, and installed packages, checks Node 22/ES2024 native replacements, and recommends the minimal capability carrier.",
		promptSnippet: "studio_check({query, cwd?, packagesToCheck?})",
		parameters: studioCheckParams,
		execute: async (_id, input, _signal, _onUpdate, ctx): Promise<AgentToolResult<StudioCheckDetails>> => {
			const details = await runStudioCheck({ ...input, cwd: input.cwd ?? ctx.cwd }, options);
			return {
				content: [{ type: "text", text: formatStudioCheckSummary(details) }],
				details,
			};
		},
	};
}

export function makeStudioVerifyTool(
	options: { events?: ExtensionAPI["events"]; execRunner?: StudioVerifyExecRunner } = {},
): ToolDefinition<typeof studioVerifyParams, StudioVerifyDetails> {
	const runner =
		options.execRunner ?? (options.events ? createEventsVerifyExecRunner(options.events) : undefined);
	return {
		name: "studio_verify",
		label: "Verify generated Skill, Pi extension, MCP, hook, or Web UI",
		namespace: STUDIO_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description:
			"Deterministic quality and security gate for skills, pure Pi extensions, MCP stdio servers, hooks, and modern HTML web UIs.",
		promptSnippet: "studio_verify({targetKind: 'skill'|'pi-extension'|'mcp'|'hook'|'web-ui', path?, mcp?})",
		parameters: studioVerifyParams,
		execute: async (_id, input, _signal, _onUpdate, ctx): Promise<AgentToolResult<StudioVerifyDetails>> => {
			const details = await runStudioVerify({ ...input, cwd: input.cwd ?? ctx.cwd }, runner, {
				hasUI: ctx.hasUI,
				confirm: (title, message) => ctx.ui.confirm(title, message),
			});
			return {
				content: [{ type: "text", text: formatVerifySummary(details) }],
				details,
			};
		},
	};
}
