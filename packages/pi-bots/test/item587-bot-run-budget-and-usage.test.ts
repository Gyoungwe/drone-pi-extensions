import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	DEFAULT_BOT_RUN_MAX_STALL,
	DEFAULT_BOT_RUN_MAX_TOKENS,
	DEFAULT_BOT_RUN_MAX_TURNS,
	parseRunArgs,
} from "../src/commands/bot.js";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { saveChildReceipt } from "../src/runtime/completion-gate.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { DEFAULT_RUN_BUDGET, type RunContext } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";

const envState = {
	workDir: "",
	agentDir: "",
	projectDir: "",
	bundledDir: "",
	prev: undefined as string | undefined,
};

beforeEach(() => {
	resetRuntimeStateForTests();
	envState.workDir = mkdtempSync(join(tmpdir(), "pi-bots-587-"));
	envState.agentDir = join(envState.workDir, "agent");
	envState.projectDir = join(envState.workDir, "project");
	envState.bundledDir = join(envState.workDir, "bundled");
	mkdirSync(join(envState.agentDir, "agents"), { recursive: true });
	mkdirSync(envState.projectDir, { recursive: true });
	mkdirSync(envState.bundledDir, { recursive: true });
	envState.prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = envState.agentDir;
	writeFileSync(
		join(envState.bundledDir, "review.md"),
		"---\nid: review\nname: Mantis\ntools: read, grep\nmemory: project\n---\nRead-only review.",
	);
});

afterEach(() => {
	if (envState.prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prev;
	rmSync(envState.workDir, { recursive: true, force: true });
});

it("parseRunArgs accepts tightening overrides strictly below defaults", () => {
	const parsed = parseRunArgs([
		"review",
		"--source",
		"schedule",
		"--max-tokens",
		"60000",
		"--max-turns",
		"8",
		"--max-stall",
		"3",
		"Run",
		"weekly",
		"audit",
	]);
	expect(parsed.error).toBeUndefined();
	expect(parsed.botId).toBe("review");
	expect(parsed.source).toBe("schedule");
	expect(parsed.prompt).toBe("Run weekly audit");
	expect(parsed.budget).toEqual({ maxTokens: 60_000, maxTurns: 8, maxStall: 3 });
});

it("parseRunArgs clamps loosening attempts strictly downward to defaults", () => {
	const parsed = parseRunArgs([
		"review",
		"--max-tokens",
		String(DEFAULT_RUN_BUDGET.maxTokens * 10),
		"--max-turns",
		String(DEFAULT_BOT_RUN_MAX_TURNS + 500),
		"--max-stall",
		String(DEFAULT_BOT_RUN_MAX_STALL + 99),
		"Audit",
	]);
	expect(parsed.error).toBeUndefined();
	expect(parsed.budget).toEqual({
		maxTokens: DEFAULT_BOT_RUN_MAX_TOKENS,
		maxTurns: DEFAULT_BOT_RUN_MAX_TURNS,
		maxStall: DEFAULT_BOT_RUN_MAX_STALL,
	});
});

it.each([
	["--max-tokens", "0"],
	["--max-tokens", "-500"],
	["--max-tokens", "NaN"],
	["--max-tokens", "12.5"],
	["--max-tokens", "abc"],
	["--max-turns", "0"],
	["--max-turns", "-2"],
	["--max-stall", "0"],
	["--max-stall", "-1"],
])("parseRunArgs rejects invalid %s %s value", (flag, badVal) => {
	const parsed = parseRunArgs(["review", flag, badVal, "Audit"]);
	expect(parsed.error).toContain(`Invalid ${flag}`);
});

it("parseRunArgs rejects missing value for budget flags", () => {
	const parsed = parseRunArgs(["review", "--max-tokens"]);
	expect(parsed.error).toContain("Invalid --max-tokens");
});

it("/bot run propagates tightened budget and emits handoffId, summary, verdict, and usage in dispatch-result details", async () => {
	const host = createFakeHost({ cwd: envState.projectDir, sessionId: "sess-587" });
	piBots(host.pi);
	await host.emitHook("session_start", {});
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});

	let capturedRunCtx: RunContext | undefined;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
		const req = p as { runContext: RunContext; reply: (v: unknown) => void };
		capturedRunCtx = req.runContext;
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => {
					await saveChildReceipt(host.pi, req.runContext.sessionId, {
						outcome: "succeeded",
						verdict: "pass",
						summary: "Weekly RSI audit completed with 2 proposals.",
					});
				},
				getTokenUsage: () => 14200,
				getUsageRecord: () => ({
					provider: "anthropic",
					model: "claude-sonnet-4",
					usage: {
						input: 10000,
						output: 2200,
						cacheRead: 1500,
						cacheWrite: 500,
						totalTokens: 14200,
						cost: { input: 0.03, output: 0.033, cacheRead: 0.001, cacheWrite: 0.002, total: 0.066 },
					},
				}),
			},
		});
	});

	const botCmd = must(host.commands.get("bot"));
	await botCmd.handler(
		"run review --source schedule --max-tokens 60000 --max-turns 8 --max-stall 3 Weekly RSI check",
		host.ctx,
	);

	expect(capturedRunCtx?.budget.maxTokens).toBe(60_000);
	expect(capturedRunCtx?.budget.maxTurns).toBe(8);
	expect(capturedRunCtx?.budget.maxStall).toBe(3);

	const msg = host.messages.at(-1) as { customType?: string; details?: Record<string, unknown> };
	expect(msg.customType).toBe("pi-bots.dispatch-result");
	expect(msg.details).toMatchObject({
		summary: "Weekly RSI audit completed with 2 proposals.",
		verdict: "pass",
		usage: {
			inputTokens: 10000,
			outputTokens: 2200,
			cacheReadTokens: 1500,
			cacheWriteTokens: 500,
			totalTokens: 14200,
			costUsd: 0.066,
		},
	});
	expect(String(msg.details?.handoffId ?? "").startsWith("ho-")).toBe(true);
});

it("/bot run does not spawn child session when --max-tokens is invalid", async () => {
	const host = createFakeHost({ cwd: envState.projectDir, sessionId: "sess-587-bad" });
	piBots(host.pi);
	await host.emitHook("session_start", {});
	let spawned = false;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, () => {
		spawned = true;
	});

	const botCmd = must(host.commands.get("bot"));
	await botCmd.handler("run review --max-tokens 0 Should fail", host.ctx);
	expect(spawned).toBe(false);
	expect(host.messages.length).toBe(0);
});
