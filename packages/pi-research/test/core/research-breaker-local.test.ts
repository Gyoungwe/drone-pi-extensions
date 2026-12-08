import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createResearchLoop } from "../../src/core/research-loop.js";
import { registerResearchExtension } from "../../src/extension.js";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function workspace() {
	const cwd = await mkdtemp(join(tmpdir(), "research-breaker-local-"));
	roots.push(cwd);
	return cwd;
}

function portsFor(cwd: string, breakerBudget: { maxBilledTokens: number; maxCost?: number }) {
	return {
		workspace: async () => ({ resultsRoot: join(cwd, "results"), obsidianVault: cwd }),
		resolveProject: async () => "fixture",
		verifyLiteratureReceipt: async () => {
			throw new Error("Unexpected library lookup");
		},
		sourceStatus: async () => {
			throw new Error("Unexpected archive lookup");
		},
		breakerBudget,
	};
}

async function trackedRun(breakerBudget: { maxBilledTokens: number; maxCost?: number }) {
	const cwd = await workspace();
	const loop = createResearchLoop(portsFor(cwd, breakerBudget));
	const { run_dir: runDir } = await loop.startResearchRun({ cwd, mode: "deep_research", query: "fixture" });
	return { cwd, loop, runDir, status: () => loop.updateResearchLoop({ cwd, runDir, action: "status" }) };
}

type Pi = Parameters<typeof registerResearchExtension>[0];
type Tool = Parameters<Pi["registerTool"]>[0];
type Listener = Parameters<NonNullable<Pi["on"]>>[1];

it("allows local OpenAI-compatible usage without cacheWrite or cost under token budget and with zero cost under maxCost", async () => {
	const tokenRun = await trackedRun({ maxBilledTokens: 100 });
	await tokenRun.loop.observeUsage(tokenRun.cwd, tokenRun.runDir, {
		reported: true,
		inputTokens: 25,
		outputTokens: 15,
	});
	expect(await tokenRun.status()).toMatchObject({
		metadata: {
			status: "running",
			slow_path: {
				measured: {
					inputTokens: 25,
					outputTokens: 15,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					billedTokens: 40,
				},
			},
		},
	});
	await tokenRun.loop.observeUsage(tokenRun.cwd, tokenRun.runDir, {
		reported: true,
		inputTokens: 40,
		outputTokens: 20,
	});
	expect(await tokenRun.status()).toMatchObject({
		metadata: {
			status: "stopped_by_breaker",
			breaker_receipt: {
				reason: "budget-exceeded",
				limitKind: "tokens",
				measured: { billedTokens: 100, cost: 0 },
			},
		},
	});

	const zeroCostRun = await trackedRun({ maxBilledTokens: 100, maxCost: 1 });
	await zeroCostRun.loop.observeUsage(zeroCostRun.cwd, zeroCostRun.runDir, {
		reported: true,
		inputTokens: 50,
		outputTokens: 50,
		cost: 0,
	});
	expect(await zeroCostRun.status()).toMatchObject({
		metadata: {
			status: "stopped_by_breaker",
			breaker_receipt: {
				reason: "budget-exceeded",
				limitKind: "tokens",
				measured: { billedTokens: 100, cost: 0 },
			},
		},
	});
});

it("fails closed when maxCost is configured for a paid model but usage omits cost", async () => {
	const missingCost = await trackedRun({ maxBilledTokens: 1000, maxCost: 0.5 });
	await missingCost.loop.observeUsage(missingCost.cwd, missingCost.runDir, {
		reported: true,
		inputTokens: 100,
		outputTokens: 50,
	});
	expect(await missingCost.status()).toMatchObject({
		metadata: {
			status: "stopped_by_breaker",
			breaker_receipt: {
				reason: "quota-unconfirmable",
				limitKind: "unknown-quota",
				measured: { unknownUsageSteps: 1 },
			},
		},
	});
});

it("handles local SDK message_end usage with zero cost and rejects negative cost through host hooks", async () => {
	const cwd = await workspace();
	const listeners = new Map<string, Listener>();
	const tools = new Map<string, Tool>();
	registerResearchExtension(
		{
			on: (name, listener) => listeners.set(name, listener),
			registerTool: (tool) => tools.set(tool.name, tool),
		},
		{
			...portsFor(cwd, { maxBilledTokens: 90, maxCost: 0.5 }),
			resolveSessionProject: async () => ({ project: "fixture" }),
			describeProject: (project) => project,
			registerTool: (pi, tool) => pi.registerTool(tool),
			run: async (work) => work(),
		},
	);
	const tool = tools.get("research_loop");
	if (!tool) throw new Error("research_loop unavailable");

	const ctx = { cwd, sessionId: "local-openai" };
	const call = (args: Record<string, unknown>) =>
		tool.execute("local-id", args, new AbortController().signal, undefined, ctx);
	const event = (name: string, payload: unknown) => listeners.get(name)?.(payload, ctx);
	const args = { action: "start", mode: "deep_research", query: "local model test" };
	const toolCall = { toolCallId: "local-id", toolName: "research_loop" };
	await event("before_agent_start", { systemPrompt: "fixture" });
	await event("message_start", { message: { role: "user" } });
	await event("message_end", {
		message: {
			role: "assistant",
			usage: { input: 20, output: 10, cost: { total: 0 } },
			content: [{ type: "toolCall", name: "research_loop", id: toolCall.toolCallId, arguments: args }],
		},
	});
	await event("tool_execution_start", { ...toolCall, args });
	await event("tool_call", { ...toolCall, input: args });
	await event("tool_execution_end", { ...toolCall, result: await call(args) });
	await event("message_end", {
		message: { role: "assistant", usage: { input: 40, output: 25, cost: { total: 0 } } },
	});
	expect(await call({ action: "status" })).toMatchObject({
		details: {
			metadata: {
				status: "stopped_by_breaker",
				breaker_receipt: { reason: "budget-exceeded", limitKind: "tokens", measured: { billedTokens: 95 } },
			},
		},
	});

	const ctxBad = { cwd, sessionId: "bad-cost" };
	await listeners.get("before_agent_start")?.({ systemPrompt: "fixture" }, ctxBad);
	await listeners.get("message_start")?.({ message: { role: "user" } }, ctxBad);
	await tool.execute(
		"bad-id",
		{ action: "start", mode: "deep_research", query: "bad cost" },
		new AbortController().signal,
		undefined,
		ctxBad,
	);
	await listeners.get("message_end")?.(
		{ message: { role: "assistant", usage: { input: 10, output: 5, cost: { total: -1 } } } },
		ctxBad,
	);
	expect(
		await tool.execute("bad-status", { action: "status" }, new AbortController().signal, undefined, ctxBad),
	).toMatchObject({
		details: {
			metadata: {
				status: "stopped_by_breaker",
				breaker_receipt: { reason: "quota-unconfirmable", limitKind: "unknown-quota" },
			},
		},
	});
});
