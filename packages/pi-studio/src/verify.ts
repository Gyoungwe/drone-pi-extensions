import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type {
	McpVerifyTarget,
	StudioVerifyApprovalContext,
	StudioVerifyDetails,
	StudioVerifyExecRunner,
	StudioVerifyTargetKind,
	VerifyCheckItem,
} from "./contracts.js";
import {
	verifyHookStatic,
	verifyPiExtensionStatic,
	verifySkillStatic,
	verifyWebUiStatic,
} from "./verify-static.js";

export interface StudioVerifyInput {
	targetKind: StudioVerifyTargetKind;
	path?: string;
	mcp?: McpVerifyTarget;
	cwd?: string;
}

async function verifyMcpConfigFileStatic(configPath: string): Promise<VerifyCheckItem[]> {
	const resolved = resolve(configPath);
	if (!existsSync(resolved)) {
		return [{ id: "mcp-config-file", status: "fail", message: `MCP config file not found: ${resolved}` }];
	}
	if (!(await stat(resolved)).isFile()) {
		return [
			{ id: "mcp-config-file", status: "fail", message: `MCP config target is not a file: ${resolved}` },
		];
	}
	try {
		const parsed = JSON.parse(await readFile(resolved, "utf8")) as { mcpServers?: unknown };
		if (
			!parsed ||
			typeof parsed !== "object" ||
			!parsed.mcpServers ||
			typeof parsed.mcpServers !== "object"
		) {
			return [
				{
					id: "mcp-config-schema",
					status: "fail",
					message: 'MCP config JSON must contain an "mcpServers" object.',
				},
			];
		}
		const entries = Object.entries(parsed.mcpServers as Record<string, unknown>);
		if (entries.length === 0) {
			return [
				{ id: "mcp-config-schema", status: "fail", message: "mcpServers must declare at least one server." },
			];
		}
		const badServers: string[] = [];
		for (const [name, cfg] of entries) {
			if (!cfg || typeof cfg !== "object") {
				badServers.push(name);
				continue;
			}
			const rec = cfg as { command?: unknown; url?: unknown; args?: unknown };
			const hasCommand = typeof rec.command === "string" && rec.command.trim().length > 0;
			const hasUrl = typeof rec.url === "string" && rec.url.trim().length > 0;
			const validArgs =
				rec.args === undefined ||
				(Array.isArray(rec.args) && rec.args.every((item) => typeof item === "string"));
			if ((!hasCommand && !hasUrl) || !validArgs) badServers.push(name);
		}
		if (badServers.length > 0) {
			return [
				{
					id: "mcp-config-schema",
					status: "fail",
					message: `Invalid MCP server entry schema: ${badServers.join(", ")}`,
				},
			];
		}
		return [
			{
				id: "mcp-config-schema",
				status: "pass",
				message: `Valid static mcp.json schema (${entries.length} server(s)); no subprocess spawned.`,
			},
		];
	} catch (error) {
		return [
			{
				id: "mcp-config-schema",
				status: "fail",
				message: `Invalid JSON in ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
			},
		];
	}
}

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SENSITIVE_ENV_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE/iu;
const BLOCKED_MCP_ENV_KEYS = new Set([
	"NODE_OPTIONS",
	"NODE_PATH",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"LD_AUDIT",
	"BASH_ENV",
	"ENV",
	"SHELLOPTS",
	"BASHOPTS",
	"PS4",
	"IFS",
	"PATH",
	"CDPATH",
	"RUBYOPT",
	"RUBYLIB",
	"PERL5OPT",
	"PERL5LIB",
	"JAVA_TOOL_OPTIONS",
	"DOTNET_STARTUP_HOOKS",
]);

function isBlockedMcpEnvKey(key: string): boolean {
	const upper = key.toUpperCase();
	return BLOCKED_MCP_ENV_KEYS.has(upper) || upper.startsWith("DYLD_") || upper.startsWith("PYTHON");
}

export function validateMcpEnv(env?: Record<string, string>): VerifyCheckItem | undefined {
	if (!env) return undefined;
	for (const key of Object.keys(env)) {
		if (!VALID_ENV_KEY_RE.test(key)) {
			return {
				id: "mcp-env",
				status: "fail",
				message: `Refused invalid MCP environment variable name: ${JSON.stringify(key)}`,
			};
		}
		if (isBlockedMcpEnvKey(key)) {
			return {
				id: "mcp-env",
				status: "fail",
				message: `Refused dangerous MCP environment variable: ${JSON.stringify(key)}`,
			};
		}
	}
	return undefined;
}

function formatMcpEnvSummary(env?: Record<string, string>): string {
	if (!env) return "(inherited only)";
	const keys = [...Object.keys(env)].sort();
	if (keys.length === 0) return "(inherited only)";
	return keys
		.map((key) => {
			const val = env[key] ?? "";
			const rendered = SENSITIVE_ENV_KEY_RE.test(key)
				? `"<redacted len=${val.length}>"`
				: JSON.stringify(val.slice(0, 120));
			return `${JSON.stringify(key)}=${rendered}`;
		})
		.join(", ");
}

function formatMcpApprovalMessage(mcp: McpVerifyTarget, effectiveCwd?: string): string {
	const argsJson = JSON.stringify(mcp.args ?? []);
	const cwdDisplay = effectiveCwd ? JSON.stringify(effectiveCwd) : "(current working directory)";
	return [
		"studio_verify requests spawning a local MCP subprocess for a 3s JSON-RPC initialize probe:",
		`Command: ${JSON.stringify(mcp.command.trim())}`,
		`Args: ${argsJson}`,
		`CWD: ${cwdDisplay}`,
		`Env: ${formatMcpEnvSummary(mcp.env)}`,
		"",
		"Allow executing this command?",
	].join("\n");
}

async function verifyMcpTarget(
	input: StudioVerifyInput,
	execRunner?: StudioVerifyExecRunner,
	approval?: StudioVerifyApprovalContext,
): Promise<{ target: string; checks: VerifyCheckItem[] }> {
	if (!input.mcp && input.path) {
		return { target: input.path, checks: await verifyMcpConfigFileStatic(input.path) };
	}
	if (!input.mcp) {
		return {
			target: "",
			checks: [
				{
					id: "mcp-config",
					status: "fail",
					message: "Provide mcp { command, args?, cwd? } or path to mcp.json for targetKind=mcp",
				},
			],
		};
	}
	const command = input.mcp.command.trim();
	const checks: VerifyCheckItem[] = [];
	if (!command || /[\0\r\n]/u.test(command)) {
		checks.push({
			id: "mcp-command",
			status: "fail",
			message: "MCP command must be a safe non-empty string.",
		});
		return { target: command, checks };
	}
	const envIssue = validateMcpEnv(input.mcp.env);
	if (envIssue) {
		checks.push(envIssue);
		return { target: command, checks };
	}
	checks.push({ id: "mcp-command", status: "pass", message: "MCP command config schema valid." });

	const effectiveCwd = input.mcp.cwd ?? input.cwd;
	if (!approval?.hasUI || !approval.confirm) {
		checks.push({
			id: "mcp-approval",
			status: "fail",
			message:
				"Refused (fail-closed): spawning an MCP stdio subprocess requires interactive UI confirmation; pass path to mcp.json for static schema-only verification.",
		});
		return { target: command, checks };
	}
	const confirmed = await approval.confirm(
		"Confirm MCP stdio probe execution",
		formatMcpApprovalMessage(input.mcp, effectiveCwd),
	);
	if (!confirmed) {
		checks.push({
			id: "mcp-approval",
			status: "fail",
			message: "Refused (fail-closed): user declined MCP subprocess confirmation.",
		});
		return { target: command, checks };
	}
	if (!execRunner) {
		checks.push({
			id: "mcp-initialize",
			status: "fail",
			message: "MCP stdio handshake requires subprocess runner.",
		});
		return { target: command, checks };
	}
	checks.push(...(await execRunner.runMcpHandshake({ ...input.mcp, cwd: effectiveCwd })));
	return { target: command, checks };
}

export async function runStudioVerify(
	input: StudioVerifyInput,
	execRunner?: StudioVerifyExecRunner,
	approval?: StudioVerifyApprovalContext,
): Promise<StudioVerifyDetails> {
	const checks: VerifyCheckItem[] = [];
	let target = input.path ?? "";

	if (input.targetKind === "skill") {
		if (!input.path) {
			checks.push({ id: "skill-path", status: "fail", message: "path is required for targetKind=skill" });
		} else {
			checks.push(...(await verifySkillStatic(input.path)));
		}
	} else if (input.targetKind === "pi-extension") {
		if (!input.path) {
			checks.push({
				id: "ext-path",
				status: "fail",
				message: "path is required for targetKind=pi-extension",
			});
		} else {
			checks.push(...(await verifyPiExtensionStatic(input.path)));
			if (checks.every((c) => c.status !== "fail") && execRunner) {
				checks.push(...(await execRunner.runCliLint(input.path, input.cwd)));
			}
		}
	} else if (input.targetKind === "mcp") {
		const mcpOutcome = await verifyMcpTarget(input, execRunner, approval);
		target = mcpOutcome.target;
		checks.push(...mcpOutcome.checks);
	} else if (input.targetKind === "hook") {
		if (!input.path) {
			checks.push({ id: "hook-path", status: "fail", message: "path is required for targetKind=hook" });
		} else {
			checks.push(...(await verifyHookStatic(input.path)));
		}
	} else if (input.targetKind === "web-ui") {
		if (!input.path) {
			checks.push({ id: "webui-path", status: "fail", message: "path is required for targetKind=web-ui" });
		} else {
			checks.push(...(await verifyWebUiStatic(input.path)));
			if (execRunner) {
				checks.push(await execRunner.runLegacyScan(input.path));
			}
		}
	}

	const ok = checks.length > 0 && checks.every((c) => c.status !== "fail");
	return { v: 1, targetKind: input.targetKind, target, ok, checks };
}

export function formatVerifySummary(details: StudioVerifyDetails): string {
	const header = `studio_verify [${details.targetKind}] ${details.ok ? "PASS" : "FAIL"} (${details.target || "n/a"})`;
	const lines = details.checks.map((c) => `- [${c.status.toUpperCase()}] ${c.id}: ${c.message}`);
	return [header, ...lines].join("\n");
}
