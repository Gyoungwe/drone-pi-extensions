import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { McpVerifyTarget, StudioVerifyExecRunner, VerifyCheckItem } from "./contracts.js";
import { validateMcpEnv } from "./verify.js";

const execFileAsync = promisify(execFile);
const MCP_HANDSHAKE_TIMEOUT_MS = 3000;

function resolveLocalCli(binaryName: string): string | undefined {
	const localBin = join(homedir(), ".local", "bin", binaryName);
	if (existsSync(localBin)) return localBin;
	return undefined;
}

async function runCommandQuiet(
	bin: string,
	args: string[],
	cwd?: string,
): Promise<{ ok: boolean; missing: boolean; stdout: string; stderr: string }> {
	try {
		const { stdout, stderr } = await execFileAsync(bin, args, {
			cwd,
			timeout: 15_000,
			maxBuffer: 4 * 1024 * 1024,
			shell: false,
		});
		return { ok: true, missing: false, stdout, stderr };
	} catch (error) {
		const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
		if (err.code === "ENOENT") {
			return { ok: false, missing: true, stdout: "", stderr: "" };
		}
		return {
			ok: false,
			missing: false,
			stdout: typeof err.stdout === "string" ? err.stdout : "",
			stderr: typeof err.stderr === "string" ? err.stderr : String(err.message ?? error),
		};
	}
}

export async function runCliLintChecks(targetPath: string, cwd?: string): Promise<VerifyCheckItem[]> {
	const resolved = resolve(targetPath);
	const checks: VerifyCheckItem[] = [];

	const oxlintBin = resolveLocalCli("oxlint") ?? "oxlint";
	const oxlintConfig = cwd ? join(cwd, ".oxlintrc.json") : undefined;
	const oxlintArgs =
		oxlintConfig && existsSync(oxlintConfig)
			? ["-c", oxlintConfig, "--deny-warnings", resolved]
			: ["--deny-warnings", resolved];
	const oxlintRes = await runCommandQuiet(oxlintBin, oxlintArgs, cwd);
	if (oxlintRes.missing) {
		checks.push({ id: "ext-oxlint", status: "skipped", message: "oxlint not installed; skipped" });
	} else if (oxlintRes.ok) {
		checks.push({ id: "ext-oxlint", status: "pass", message: "oxlint passed with 0 warnings" });
	} else {
		const detail = (oxlintRes.stdout || oxlintRes.stderr).trim().slice(0, 300);
		checks.push({ id: "ext-oxlint", status: "fail", message: `oxlint failed: ${detail}` });
	}

	const jscpdBin = resolveLocalCli("jscpd") ?? "jscpd";
	const jscpdRes = await runCommandQuiet(jscpdBin, ["--silent", "--threshold", "0", resolved], cwd);
	if (jscpdRes.missing) {
		checks.push({ id: "ext-jscpd", status: "skipped", message: "jscpd not installed; skipped" });
	} else if (jscpdRes.ok) {
		checks.push({ id: "ext-jscpd", status: "pass", message: "jscpd passed with 0 clones" });
	} else {
		const detail = (jscpdRes.stdout || jscpdRes.stderr).trim().slice(0, 300);
		checks.push({ id: "ext-jscpd", status: "fail", message: `jscpd reported duplicates: ${detail}` });
	}

	return checks;
}

function parseMcpInitializeBuffer(buffer: string): VerifyCheckItem | undefined {
	for (const line of buffer.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		try {
			const msg = JSON.parse(trimmed) as { jsonrpc?: string; id?: number; result?: unknown; error?: unknown };
			if (msg.jsonrpc === "2.0" && msg.id === 1) {
				if (msg.result && typeof msg.result === "object") {
					return { id: "mcp-initialize", status: "pass", message: "MCP stdio JSON-RPC initialize succeeded" };
				}
				return {
					id: "mcp-initialize",
					status: "fail",
					message: `MCP initialize returned error: ${JSON.stringify(msg.error ?? msg)}`,
				};
			}
		} catch {
			// Wait for complete JSON line.
		}
	}
	return undefined;
}

export async function runMcpStdioHandshake(mcp: McpVerifyTarget): Promise<VerifyCheckItem[]> {
	const command = mcp.command.trim();
	if (!command || /[\0\r\n]/u.test(command)) {
		return [
			{
				id: "mcp-command",
				status: "fail",
				message: "MCP command must be a non-empty executable path or name.",
			},
		];
	}
	const envIssue = validateMcpEnv(mcp.env);
	if (envIssue) return [envIssue];

	const child = spawn(command, mcp.args ?? [], {
		cwd: mcp.cwd,
		env: mcp.env ? { ...process.env, ...mcp.env } : process.env,
		stdio: ["pipe", "pipe", "pipe"],
		shell: false,
	});
	const request = `${JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "pi-studio", version: "0.1.0" },
		},
	})}\n`;

	try {
		const outcome = await new Promise<VerifyCheckItem>((resolveOutcome) => {
			let settled = false;
			let buffer = "";
			const finish = (item: VerifyCheckItem) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolveOutcome(item);
			};
			const timer = setTimeout(() => {
				finish({
					id: "mcp-initialize",
					status: "fail",
					message: `MCP stdio initialize timed out after ${MCP_HANDSHAKE_TIMEOUT_MS}ms`,
				});
			}, MCP_HANDSHAKE_TIMEOUT_MS);

			child.on("error", (error) => {
				finish({
					id: "mcp-initialize",
					status: "fail",
					message: `Failed to spawn MCP server: ${error.message}`,
				});
			});
			child.on("exit", (code, signal) => {
				finish({
					id: "mcp-initialize",
					status: "fail",
					message: `MCP server exited before initialize response (code=${code ?? "null"}, signal=${signal ?? "null"})`,
				});
			});
			child.stdout.on("data", (chunk: Buffer) => {
				buffer += chunk.toString("utf8");
				const parsed = parseMcpInitializeBuffer(buffer);
				if (parsed) finish(parsed);
			});
			child.stdin.write(request);
		});
		return [outcome];
	} finally {
		if (!child.killed) child.kill("SIGKILL");
	}
}

export function createFullVerifyExecRunner(): StudioVerifyExecRunner {
	return {
		runCliLint: runCliLintChecks,
		runMcpHandshake: runMcpStdioHandshake,
	};
}
