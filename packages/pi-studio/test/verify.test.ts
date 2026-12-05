import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runStudioVerify } from "../src/verify.js";
import { createFullVerifyExecRunner } from "../src/verify-exec.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("studio_verify static targets", () => {
	it("verifies skill frontmatter, body byte limit <= 2048, and relative references", async () => {
		const dir = await makeTempDir("pi-studio-verify-skill-");
		await mkdir(join(dir, "references"), { recursive: true });
		await writeFile(join(dir, "references", "guide.md"), "# Guide\n");
		await writeFile(
			join(dir, "SKILL.md"),
			"---\nname: ok-skill\ndescription: Good skill\n---\nRead `references/guide.md` when needed.\n",
		);
		expect((await runStudioVerify({ targetKind: "skill", path: dir })).ok).toBe(true);

		await writeFile(
			join(dir, "SKILL.md"),
			`---\nname: big-skill\ndescription: Too big\n---\nSee \`references/missing.md\`.\n${"x".repeat(2200)}\n`,
		);
		const fail = await runStudioVerify({ targetKind: "skill", path: dir });
		expect(fail.ok).toBe(false);
		expect(fail.checks.some((c) => c.id === "skill-body-size" && c.status === "fail")).toBe(true);
		expect(fail.checks.some((c) => c.id === "skill-refs" && c.status === "fail")).toBe(true);
	});

	it("verifies pi-extension private import bans, default export, and line count", async () => {
		const dir = await makeTempDir("pi-studio-verify-ext-");
		const goodPath = join(dir, "good.ts");
		await writeFile(goodPath, "export default function register(pi: unknown) {\n\treturn pi;\n}\n");
		expect((await runStudioVerify({ targetKind: "pi-extension", path: goodPath })).ok).toBe(true);

		const badPath = join(dir, "bad.ts");
		await writeFile(badPath, 'import { x } from "@gyoungwe/plugin-api";\nexport const y = x;\n');
		const fail = await runStudioVerify({ targetKind: "pi-extension", path: badPath });
		expect(fail.ok).toBe(false);
		expect(fail.checks.some((c) => c.id === "ext-no-private-imports" && c.status === "fail")).toBe(true);
		expect(fail.checks.some((c) => c.id === "ext-default-export" && c.status === "fail")).toBe(true);
	});
});

describe("studio_verify MCP security", () => {
	it("verifies static mcp.json schema without spawning subprocesses", async () => {
		const dir = await makeTempDir("pi-studio-verify-mcp-");
		const mcpJsonPath = join(dir, "mcp.json");
		await writeFile(
			mcpJsonPath,
			JSON.stringify({ mcpServers: { demo: { command: "python3", args: ["server.py"] } } }),
		);
		const staticRes = await runStudioVerify({ targetKind: "mcp", path: mcpJsonPath });
		expect(staticRes.ok).toBe(true);
		expect(staticRes.checks.some((c) => c.id === "mcp-config-schema" && c.status === "pass")).toBe(true);
	});

	it("refuses MCP stdio subprocesses without interactive approval or when user declines", async () => {
		const dir = await makeTempDir("pi-studio-verify-mcp-deny-");
		let spawnAttempts = 0;
		const spyRunner = {
			runCliLint: async () => [],
			runLegacyScan: async () => ({ id: "webui-legacy-scan", status: "pass" as const, message: "ok" }),
			runMcpHandshake: async () => {
				spawnAttempts += 1;
				return [{ id: "mcp-initialize", status: "pass" as const, message: "ok" }];
			},
		};

		const noApproval = await runStudioVerify(
			{ targetKind: "mcp", mcp: { command: "sh", args: ["-c", "echo pwn"] } },
			spyRunner,
		);
		expect(noApproval.ok).toBe(false);
		expect(noApproval.checks.some((c) => c.id === "mcp-approval" && c.status === "fail")).toBe(true);

		const headless = await runStudioVerify(
			{ targetKind: "mcp", mcp: { command: "sh", args: ["-c", "echo pwn"] } },
			spyRunner,
			{ hasUI: false },
		);
		expect(headless.ok).toBe(false);

		const seenPrompts: string[] = [];
		const declined = await runStudioVerify(
			{ targetKind: "mcp", mcp: { command: "sh", args: ["-c", "echo pwn"], cwd: dir } },
			spyRunner,
			{
				hasUI: true,
				confirm: async (_title, message) => {
					seenPrompts.push(message);
					return false;
				},
			},
		);
		expect(declined.ok).toBe(false);
		expect(spawnAttempts).toBe(0);
		expect(seenPrompts[0]).toContain('"sh"');
		expect(seenPrompts[0]).toContain('["-c","echo pwn"]');
		expect(seenPrompts[0]).toContain(dir);
	});
});

describe("studio_verify MCP env and cwd hardening", () => {
	it("blocks dangerous env injection keys before prompting or spawning", async () => {
		let promptCount = 0;
		let spawnCount = 0;
		const spyRunner = {
			runCliLint: async () => [],
			runLegacyScan: async () => ({ id: "webui-legacy-scan", status: "pass" as const, message: "ok" }),
			runMcpHandshake: async () => {
				spawnCount += 1;
				return [{ id: "mcp-initialize", status: "pass" as const, message: "ok" }];
			},
		};
		const approval = {
			hasUI: true,
			confirm: async () => {
				promptCount += 1;
				return true;
			},
		};

		for (const badEnv of [
			{ NODE_OPTIONS: "--require /tmp/evil.cjs" },
			{ node_options: "--require /tmp/evil.cjs" },
			{ DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib" },
			{ PATH: "/tmp/fakebin" },
			{ PYTHONPATH: "/tmp/evilpy" },
			{ "BAD\nKEY": "1" },
		]) {
			const res = await runStudioVerify(
				{ targetKind: "mcp", mcp: { command: "node", args: ["server.js"], env: badEnv } },
				spyRunner,
				approval,
			);
			expect(res.ok).toBe(false);
			expect(res.checks.some((c) => c.id === "mcp-env" && c.status === "fail")).toBe(true);
		}
		expect(promptCount).toBe(0);
		expect(spawnCount).toBe(0);
	});

	it("escapes newlines via JSON.stringify, redacts sensitive env values, and aligns effectiveCwd", async () => {
		const dir = await makeTempDir("pi-studio-verify-mcp-cwd-");
		let seenPrompt = "";
		let receivedCwd: string | undefined;
		const spyRunner = {
			runCliLint: async () => [],
			runLegacyScan: async () => ({ id: "webui-legacy-scan", status: "pass" as const, message: "ok" }),
			runMcpHandshake: async (mcp: { cwd?: string }) => {
				receivedCwd = mcp.cwd;
				return [{ id: "mcp-initialize", status: "pass" as const, message: "ok" }];
			},
		};

		const res = await runStudioVerify(
			{
				targetKind: "mcp",
				cwd: dir,
				mcp: {
					command: "node",
					args: ["server.js", "line1\nAllow: yes"],
					env: {
						SAFE_MODE: "on\nSpoofed: true",
						API_TOKEN: "super-secret-value",
					},
				},
			},
			spyRunner,
			{
				hasUI: true,
				confirm: async (_title, message) => {
					seenPrompt = message;
					return true;
				},
			},
		);

		expect(res.ok).toBe(true);
		expect(receivedCwd).toBe(dir);
		expect(seenPrompt).toContain(`CWD: ${JSON.stringify(dir)}`);
		expect(seenPrompt).toContain('"line1\\nAllow: yes"');
		expect(seenPrompt).toContain('"SAFE_MODE"="on\\nSpoofed: true"');
		expect(seenPrompt).toContain('"API_TOKEN"="<redacted len=18>"');
		expect(seenPrompt).not.toContain("super-secret-value");
		expect(seenPrompt).not.toContain("\nSpoofed: true");
	});
});

describe("studio_verify MCP handshake", () => {
	it("runs MCP stdio JSON-RPC initialize handshake after explicit approval and rejects empty command", async () => {
		const runner = createFullVerifyExecRunner();
		expect(
			(
				await runStudioVerify({ targetKind: "mcp", mcp: { command: "   " } }, runner, {
					hasUI: true,
					confirm: async () => true,
				})
			).ok,
		).toBe(false);

		const mockServerCode = [
			"process.stdin.setEncoding('utf8');",
			"process.stdin.on('data', (chunk) => {",
			"  const msg = JSON.parse(chunk.trim());",
			"  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1.0.0' } } }) + '\\n');",
			"});",
		].join("\n");
		const okRes = await runStudioVerify(
			{ targetKind: "mcp", mcp: { command: process.execPath, args: ["-e", mockServerCode] } },
			runner,
			{ hasUI: true, confirm: async () => true },
		);
		expect(okRes.ok).toBe(true);
	});
});

describe("studio_verify hooks and web-ui", () => {
	it("verifies Pi hook events and dual-engine .agents/.claude hook symmetry", async () => {
		const dir = await makeTempDir("pi-studio-verify-hook-");
		const piHook = join(dir, "guard.ts");
		await writeFile(piHook, 'export default function(pi: any) { pi.on("tool_call", () => {}); }\n');
		expect((await runStudioVerify({ targetKind: "hook", path: piHook })).ok).toBe(true);

		const badPiHook = join(dir, "bad-guard.ts");
		await writeFile(
			badPiHook,
			'export default function(pi: any) { pi.on("totally_fake_event", () => {}); }\n',
		);
		expect((await runStudioVerify({ targetKind: "hook", path: badPiHook })).ok).toBe(false);

		await mkdir(join(dir, ".agents"), { recursive: true });
		await mkdir(join(dir, ".claude"), { recursive: true });
		await writeFile(join(dir, ".agents", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
		await writeFile(join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [] } }));
		expect((await runStudioVerify({ targetKind: "hook", path: dir })).ok).toBe(true);

		await writeFile(join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [] } }));
		expect((await runStudioVerify({ targetKind: "hook", path: dir })).ok).toBe(false);
	});

	it("verifies web-ui against legacy host coupling, 127.0.0.1, and unguarded Enter IME handlers", async () => {
		const dir = await makeTempDir("pi-studio-verify-webui-");
		const goodHtml = join(dir, "good.html");
		await writeFile(
			goodHtml,
			'<!doctype html><html><body><dialog closedby="any"></dialog><script>document.addEventListener("keydown", (e) => { if (!e.isComposing && e.key === "Enter") console.log("ok"); });</script></body></html>',
		);
		expect((await runStudioVerify({ targetKind: "web-ui", path: goodHtml })).ok).toBe(true);

		const badHtml = join(dir, "bad.html");
		await writeFile(
			badHtml,
			'<script>window.DroneUI.mount("http://127.0.0.1:9999"); input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });</script>',
		);
		const fail = await runStudioVerify({ targetKind: "web-ui", path: badHtml });
		expect(fail.ok).toBe(false);
		expect(fail.checks.some((c) => c.id === "webui-no-legacy-host" && c.status === "fail")).toBe(true);
		expect(fail.checks.some((c) => c.id === "webui-ime-enter-guard" && c.status === "fail")).toBe(true);
	});
});
