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
import { buildOutcome } from "../src/runtime/dispatch-attempt.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import {
	DEFAULT_RUN_BUDGET,
	type RunContext,
	type RunRecord,
	type SubagentUpdateDetails,
} from "../src/types.js";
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
	["--max-tokens", "Infinity"],
	["--max-tokens", "-Infinity"],
	["--max-tokens", "12.5"],
	["--max-tokens", "1e30"],
	["--max-tokens", "1e5"],
	["--max-tokens", "9007199254740993"],
	["--max-tokens", " 60000 "],
	["--max-tokens", "+100"],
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

it("parseRunArgs handles --flag=value, glued text rejection, duplicate tightening, and never alters task body", () => {
	const eqTight = parseRunArgs(["review", "--source=schedule", "--max-tokens=60000", "Audit", "now"]);
	expect(eqTight.error).toBeUndefined();
	expect(eqTight.source).toBe("schedule");
	expect(eqTight.budget).toEqual({ maxTokens: 60_000 });
	expect(eqTight.prompt).toBe("Audit now");

	const eqClamp = parseRunArgs(["review", "--max-tokens=9999999", "Audit"]);
	expect(eqClamp.error).toBeUndefined();
	expect(eqClamp.budget).toEqual({ maxTokens: DEFAULT_BOT_RUN_MAX_TOKENS });
	expect(eqClamp.prompt).toBe("Audit");

	const glued = parseRunArgs(["review", "--max-tokens=9999999Audit"]);
	expect(glued.error).toContain("Invalid --max-tokens");

	const duplicateNoLoosen = parseRunArgs([
		"review",
		"--max-tokens",
		"60000",
		"--max-tokens",
		"2000000",
		"--max-turns=4",
		"--max-turns=16",
		"Audit",
	]);
	expect(duplicateNoLoosen.error).toBeUndefined();
	expect(duplicateNoLoosen.budget).toEqual({ maxTokens: 60_000, maxTurns: 4 });

	const promptWithFlags = parseRunArgs([
		"review",
		"--max-tokens",
		"60000",
		"Check",
		"why",
		"--max-tokens",
		"2000000",
		"and",
		"--max-tokens=0",
		"failed",
	]);
	expect(promptWithFlags.error).toBeUndefined();
	expect(promptWithFlags.budget).toEqual({ maxTokens: 60_000 });
	expect(promptWithFlags.prompt).toBe("Check why --max-tokens 2000000 and --max-tokens=0 failed");

	const protoKeyPrompt = parseRunArgs(["review", "constructor", "and", "toString", "bug"]);
	expect(protoKeyPrompt.error).toBeUndefined();
	expect(protoKeyPrompt.budget).toBeUndefined();
	expect(protoKeyPrompt.prompt).toBe("constructor and toString bug");

	const terminator = parseRunArgs(["review", "--", "--max-tokens", "60000", "literal"]);
	expect(terminator.error).toBeUndefined();
	expect(terminator.budget).toBeUndefined();
	expect(terminator.prompt).toBe("--max-tokens 60000 literal");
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

it("/bot run falls back safely when child handle usage getters throw after disposal", async () => {
	const host = createFakeHost({ cwd: envState.projectDir, sessionId: "sess-587-disposed" });
	piBots(host.pi);
	await host.emitHook("session_start", {});
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
		const req = p as { runContext: RunContext; reply: (v: unknown) => void };
		let disposed = false;
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => {
					await saveChildReceipt(host.pi, req.runContext.sessionId, {
						outcome: "succeeded",
						verdict: "pass",
						summary: "Done before disposal.",
					});
				},
				dispose: () => {
					disposed = true;
				},
				getUsageRecord: () => {
					if (disposed) throw new Error("disposed");
					return undefined;
				},
				getTokenUsage: () => {
					if (disposed) throw new Error("disposed");
					return 3200;
				},
			},
		});
	});

	const botCmd = must(host.commands.get("bot"));
	await botCmd.handler("run review --max-tokens=60000 Disposed usage fallback check", host.ctx);
	const msg = host.messages.at(-1) as { customType?: string; details?: Record<string, unknown> };
	expect(msg.customType).toBe("pi-bots.dispatch-result");
	expect(msg.details?.usage).toMatchObject({ totalTokens: 3200, costUsd: 0 });
});

it("parseRunArgs fails closed when --source is missing a value, invalid, or followed by another flag (Carbon R1 #4)", () => {
	const swallowed = parseRunArgs(["review", "--source", "--max-tokens", "60000", "task"]);
	expect(swallowed.error).toContain("Invalid --source");
	expect(swallowed.budget).toBeUndefined();

	expect(parseRunArgs(["review", "--source", "bogus", "--max-tokens", "60000", "task"]).error).toContain(
		"Invalid --source",
	);
	expect(parseRunArgs(["review", "--source=bogus", "--max-tokens", "60000", "task"]).error).toContain(
		"Invalid --source",
	);
	expect(parseRunArgs(["review", "--source"]).error).toContain("Invalid --source");

	const validInteractive = parseRunArgs(["review", "--source=interactive", "--max-tokens=60000", "task"]);
	expect(validInteractive.error).toBeUndefined();
	expect(validInteractive.source).toBe("interactive");
	expect(validInteractive.budget).toEqual({ maxTokens: 60_000 });

	const dupSource = parseRunArgs([
		"review",
		"--source",
		"schedule",
		"--max-tokens",
		"60000",
		"--source",
		"interactive",
		"task",
	]);
	expect(dupSource.error).toContain("Duplicate --source");
	expect(parseRunArgs(["review", "--source=channel", "--source=interactive", "task"]).error).toContain(
		"Duplicate --source",
	);
});

it("buildOutcome catches disposed getLastAssistantText errors cleanly (Carbon R1 #8)", () => {
	const record: RunRecord = {
		v: 1,
		runId: "run-disposed",
		rootRunId: "root-disposed",
		sessionId: "sess-disposed",
		from: "main",
		to: "review",
		depth: 1,
		round: 1,
		status: "completed",
		state: "finished",
		revision: 1,
		cwd: envState.projectDir,
		task: "check",
		tokenUsage: 500,
		startedAt: new Date().toISOString(),
	};
	const base: SubagentUpdateDetails = {
		v: 1,
		runId: record.runId,
		rootRunId: record.rootRunId,
		from: record.from,
		to: record.to,
		depth: 1,
		round: 1,
		status: "completed",
	};
	const outcome = buildOutcome(record, base, {
		sessionId: record.sessionId,
		prompt: async () => undefined,
		getLastAssistantText: () => {
			throw new Error("disposed getLastAssistantText");
		},
	});
	expect(outcome.text).toBe("");
	expect(outcome.usage?.totalTokens).toBe(500);
});
