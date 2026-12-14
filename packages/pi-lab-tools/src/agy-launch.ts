import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AcpUsage } from "./agy-acp.js";

export interface Profile {
	home: string;
	geminiDir: string;
	appDataDir: string;
}

const allowed = new Set(["PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL"]);

export function agyEnvironment(env: NodeJS.ProcessEnv, profile?: Profile): NodeJS.ProcessEnv {
	const base: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (
			allowed.has(key) ||
			(key.startsWith("LC_") && !/inspect|key|secret|token|pass(word|wd)|credential/iu.test(key))
		)
			base[key] = value;
	}
	return {
		...base,
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		...(profile
			? {
					HOME: profile.home,
					GEMINI_HOME: profile.geminiDir,
					ANTIGRAVITY_APP_DATA_DIR: profile.appDataDir,
					AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
				}
			: {}),
	};
}
// The CLI only generates text. Never give it the project or native executors.
const agent = `---
name: pi-model
description: Pi inference only
mainAgent: true
subagent: false
inheritMcp: false
excludeDefaultComponents: true
tools: []
---
# Instructions
Answer the Pi transcript. Never execute actions. To request a tool return ONLY
<pi_tool>{"name":"tool_name","arguments":{}}</pi_tool>
using a declared tool. Wait for Pi's tool result before continuing.
Never emit a stray </pi_tool> or discuss <pi_tool> tags outside a tool call.
Keep each <pi_tool> JSON call concise (under ~8 KB / ~200 lines); for large files or multi-file batch setups, write one file or smaller chunk per tool call so JSON stays valid and never hits the output token cap.`;

export const PI_TOOL_RECOVERY_PROMPT =
	"Your previous <pi_tool> JSON call was malformed or truncated near the output limit. Re-emit a single valid, smaller <pi_tool>{...}</pi_tool> call now (split large writes into smaller single-file calls). Do not apologize.";

export function diagnostic(message: string) {
	if (/truncated_pi_tool/iu.test(message))
		return "Antigravity 单次工具调用内容过长被截断，请发「继续」让助手分段写入。";
	if (/invalid_pi_tool/iu.test(message))
		return "Antigravity 返回的工具调用格式异常，请点重试或发「继续」恢复。";
	if (/empty result/iu.test(message)) return "Antigravity 本轮未返回内容，请点重试或发「继续」恢复。";
	if (/quota|credits balance|429|resource.exhausted|rate.limit|usage limit/iu.test(message))
		return "Antigravity 额度不足或已达上限，请用 agy usage 查看恢复时间。";
	if (/login|log in|auth|sign.in|credential|401|onboard/iu.test(message))
		return "Antigravity 尚未登录或授权已过期，请运行 agy login 或在提供商设置中重新登录。";
	return "Antigravity CLI 请求失败，请检查 agy 版本、网络与登录状态。";
}

export function applyAcpUsage(msg: AssistantMessage, usage: AcpUsage) {
	const input = usage.inputTokens ?? msg.usage.input;
	const output = usage.outputTokens ?? msg.usage.output;
	Object.assign(msg.usage, {
		input,
		output,
		cacheRead: usage.cachedReadTokens ?? msg.usage.cacheRead,
		cacheWrite: usage.cachedWriteTokens ?? msg.usage.cacheWrite,
		totalTokens: usage.totalTokens ?? input + output,
		...(typeof usage.thoughtTokens === "number" ? { reasoning: usage.thoughtTokens } : {}),
	});
}

export function applyLegacyUsage(msg: AssistantMessage, usage: Record<string, number> | undefined) {
	if (!usage) return;
	Object.assign(msg.usage, {
		input: usage.input_tokens ?? 0,
		output: usage.output_tokens ?? 0,
		cacheRead: usage.cache_read_tokens ?? 0,
		totalTokens: usage.total_tokens ?? 0,
		reasoning: usage.thinking_tokens ?? 0,
	});
}

async function writeAgyAgent(cwd: string) {
	const dir = join(cwd, ".agents", "agents", "pi-model");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "agent.md"), agent, { mode: 0o600 });
}

export async function prepareAgy(cwd: string) {
	await writeAgyAgent(cwd);
	return [
		"--agent",
		"pi-model",
		"--settings",
		JSON.stringify({ trustedWorkspaces: [cwd] }),
		"--disable-slash-commands",
		"--mode",
		"auto",
		"--dangerously-skip-permissions",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
	];
}

export async function prepareAgyAcp(cwd: string) {
	await writeAgyAgent(cwd);
	// Isolation is enforced via agyEnvironment() env vars; --app-data-dir/--gemini-dir expect relative names
	// and cause agy acp to exit immediately if given absolute paths.
	return ["acp", "--stdio", "--agent", "pi-model", "--include-default-customizations=false"];
}
