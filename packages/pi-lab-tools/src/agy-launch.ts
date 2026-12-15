import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AcpUsage } from "./agy-acp.js";
import type { AgyErrorInfo } from "./agy-usage.js";

export interface Profile {
	home: string;
	geminiDir: string;
	appDataDir: string;
}

const ALLOWED_ENV = new Set([
	"PATH",
	"HOME",
	"LANG",
	"TMPDIR",
	"USER",
	"SHELL",
	"USERPROFILE",
	"SYSTEMROOT",
	"WINDIR",
	"TEMP",
	"TMP",
	"APPDATA",
	"LOCALAPPDATA",
	"COMSPEC",
	"PATHEXT",
	"OS",
	"USERNAME",
	"PROGRAMDATA",
	"HOMEDRIVE",
	"HOMEPATH",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
]);

const SENSITIVE_ENV = /inspect|key|secret|token|pass(word|wd)|credential/iu;

function setEnvVar(
	target: NodeJS.ProcessEnv,
	seen: Map<string, string>,
	key: string,
	value: string | undefined,
) {
	const upper = key.toUpperCase();
	const prev = seen.get(upper);
	if (prev && prev !== key) delete target[prev];
	target[key] = value;
	seen.set(upper, key);
}

export function agyEnvironment(env: NodeJS.ProcessEnv, profile?: Profile): NodeJS.ProcessEnv {
	const base: NodeJS.ProcessEnv = {};
	const seen = new Map<string, string>();
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (SENSITIVE_ENV.test(key) || SENSITIVE_ENV.test(upper)) continue;
		if (ALLOWED_ENV.has(upper) || upper.startsWith("LC_")) setEnvVar(base, seen, key, value);
	}
	setEnvVar(base, seen, "AGY_CLI_DISABLE_AUTO_UPDATE", "1");
	if (profile) {
		setEnvVar(base, seen, "HOME", profile.home);
		setEnvVar(base, seen, "USERPROFILE", profile.home);
		setEnvVar(base, seen, "GEMINI_HOME", profile.geminiDir);
		setEnvVar(base, seen, "ANTIGRAVITY_APP_DATA_DIR", profile.appDataDir);
		setEnvVar(base, seen, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1");
	}
	return base;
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
Answer the Pi transcript. Never execute actions. To request a tool from the current turn's declared tools list, return ONLY a <pi_tool>...</pi_tool> block containing a single JSON object with exact keys "name" (must exactly match a name from the current turn's tools list) and "arguments" (a JSON object). Wait for Pi's tool result before continuing.
Never invent placeholder tool names, never emit a stray </pi_tool>, and never discuss <pi_tool> tags outside a tool call.
Keep each <pi_tool> JSON call concise (under ~8 KB / ~200 lines); for large files or multi-file batch setups, write one file or smaller chunk per tool call so JSON stays valid and never hits the output token cap.`;

export const PI_TOOL_RECOVERY_PROMPT =
	"Your previous <pi_tool> JSON call was malformed, undeclared, or truncated near the output limit. Re-emit a single valid, smaller <pi_tool>{...}</pi_tool> call using an exact declared tool name now (split large writes into smaller single-file calls). Do not apologize.";

function readErrorInfo(error: unknown): Partial<AgyErrorInfo> {
	if (!error || typeof error !== "object") return {};
	const rec = error as Record<string, unknown>;
	return {
		...(typeof rec.stage === "string" ? { stage: rec.stage as AgyErrorInfo["stage"] } : {}),
		...(typeof rec.kind === "string" ? { kind: rec.kind as AgyErrorInfo["kind"] } : {}),
		...(typeof rec.rpcCode === "number" ? { rpcCode: rec.rpcCode } : {}),
		...(typeof rec.retryable === "boolean" ? { retryable: rec.retryable } : {}),
	};
}

export function diagnostic(error: unknown) {
	const raw = error instanceof Error ? error.message : String(error);
	const info = readErrorInfo(error);
	if (/truncated_pi_tool/iu.test(raw) || info.kind === "truncated")
		return "Antigravity 单次工具调用内容过长被截断，请发「继续」让助手分段写入。";
	if (/invalid_pi_tool/iu.test(raw) || info.kind === "protocol")
		return "Antigravity 返回的工具调用格式异常，请点重试或发「继续」恢复。";
	if (/empty result/iu.test(raw)) return "Antigravity 本轮未返回内容，请点重试或发「继续」恢复。";
	if (info.kind === "cancel") return "已取消";
	if (
		info.kind === "quota" ||
		/quota|credits balance|429|resource.exhausted|rate.limit|usage limit/iu.test(raw)
	)
		return "Antigravity 额度不足或已达上限，请用 agy usage 查看恢复时间。";
	if (info.kind === "auth" || /login|log in|auth|sign.in|credential|401|onboard/iu.test(raw))
		return "Antigravity 尚未登录或授权已过期，请运行 agy login 或在提供商设置中重新登录。";
	if (info.kind === "timeout" || /timeout|timed?\s*out|deadline/iu.test(raw)) {
		const stage = info.stage ? ` [${info.stage}]` : "";
		return `Antigravity CLI 请求超时${stage}，请点重试或发「继续」恢复。`;
	}
	if (info.kind === "rpc" || info.stage) {
		const parts = [
			info.stage ? `stage=${info.stage}` : undefined,
			info.kind ? `kind=${info.kind}` : undefined,
			typeof info.rpcCode === "number" ? `code=${info.rpcCode}` : undefined,
			typeof info.retryable === "boolean" ? `retryable=${info.retryable}` : undefined,
		].filter((p): p is string => Boolean(p));
		const suffix = parts.length > 0 ? `（${parts.join(", ")}）` : "";
		return `Antigravity CLI 请求失败${suffix}，请检查 agy 版本、网络与登录状态。`;
	}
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

const acpCleanup = { installed: false, entries: new Set<{ killSync: () => void }>() };
const cleanupAllAcpSync = () => {
	for (const entry of acpCleanup.entries) entry.killSync();
	acpCleanup.entries.clear();
};

export function registerAcpCleanup(proc: ChildProcessWithoutNullStreams, cwd: string, clearIdle: () => void) {
	const entry = {
		killSync: () => {
			clearIdle();
			if (proc.exitCode === null) proc.kill();
			try {
				rmSync(cwd, { recursive: true, force: true });
			} catch {
				// Best-effort temp dir cleanup on process exit.
			}
		},
	};
	acpCleanup.entries.add(entry);
	if (!acpCleanup.installed) {
		acpCleanup.installed = true;
		process.on("exit", cleanupAllAcpSync);
		for (const sig of ["SIGINT", "SIGTERM"] as const) {
			const onSig = () => {
				cleanupAllAcpSync();
				if (process.listenerCount(sig) === 1) {
					process.off(sig, onSig);
					process.kill(process.pid, sig);
				}
			};
			process.on(sig, onSig);
		}
	}
	return () => acpCleanup.entries.delete(entry);
}
