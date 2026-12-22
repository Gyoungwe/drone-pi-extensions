import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { checkDispatchGuards, effectivePermission } from "../src/runtime/guards.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readRunRecord } from "../src/store/runs.js";
import type { BotDefinition, HandoffBrief } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";
import { reportSuccess } from "./lifecycle-test-helpers.js";

const VALID_BRIEF: HandoffBrief = {
	goal: "Inspect module",
	scope: "src/",
	acceptance: "Report findings",
	verify: "Cite file paths",
	report: "Concise summary",
};

const envState = {
	workDir: "",
	agentDir: "",
	projectDir: "",
	bundledDir: "",
	prev: undefined as string | undefined,
};

function makeBot(overrides: Partial<BotDefinition> = {}): BotDefinition {
	return {
		id: "worker",
		idDerived: false,
		name: "Worker",
		description: "Helper bot",
		tools: ["read", "grep"],
		skills: [],
		extensions: [],
		mcpServers: [],
		memoryAccess: {},
		permission: "ask",
		calls: "*",
		schedule: [],
		enabled: true,
		prompt: "Do work.",
		sourceKind: "bundled",
		sourcePath: "/bundled/worker.md",
		sha256: "abc",
		bundled: true,
		bundledVerified: true,
		...overrides,
	};
}

beforeEach(() => {
	resetRuntimeStateForTests();
	envState.workDir = mkdtempSync(join(tmpdir(), "pi-bots-disp-"));
	envState.agentDir = join(envState.workDir, "agent");
	envState.projectDir = join(envState.workDir, "project");
	envState.bundledDir = join(envState.workDir, "bundled");
	mkdirSync(join(envState.agentDir, "agents"), { recursive: true });
	mkdirSync(envState.projectDir, { recursive: true });
	mkdirSync(envState.bundledDir, { recursive: true });
	envState.prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = envState.agentDir;
});

afterEach(() => {
	if (envState.prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prev;
	rmSync(envState.workDir, { recursive: true, force: true });
});

it("enforces depth, cycle, rework rounds, and review ban", () => {
	const target = makeBot({ id: "beta", tools: ["read", "grep"] });
	const base = {
		callerBotId: "main",
		targetBot: target,
		callChain: ["main"],
		depth: 1,
		totalRuns: 1,
		activeInParent: 0,
		pairRoundCount: 0,
		totalTokens: 0,
	};
	expect(
		checkDispatchGuards({ ...base, callerBotId: "review", callChain: ["main", "review"], depth: 2 }),
	).toMatch(/Review bot/i);
	expect(
		checkDispatchGuards({ ...base, callerBotId: "alpha", callChain: ["main", "alpha", "gamma"], depth: 3 }),
	).toMatch(/depth limit/i);
	expect(
		checkDispatchGuards({
			...base,
			callerBotId: "alpha",
			targetBot: makeBot({ id: "alpha" }),
			callChain: ["main", "alpha"],
			depth: 2,
		}),
	).toMatch(/Cycle detected/i);
	expect(checkDispatchGuards({ ...base, pairRoundCount: 2 })).toMatch(/Rework round limit/i);
});

it("enforces total runs, parallel limit, token budget, required_tools, and permission:full depth=1", () => {
	const target = makeBot({ id: "beta", tools: ["read", "grep"] });
	const base = {
		callerBotId: "main",
		targetBot: target,
		callChain: ["main"],
		depth: 1,
		totalRuns: 1,
		activeInParent: 0,
		pairRoundCount: 0,
		totalTokens: 0,
	};
	expect(checkDispatchGuards({ ...base, totalRuns: 24 })).toMatch(/Root run limit/i);
	expect(checkDispatchGuards({ ...base, activeInParent: 6 })).toMatch(/Parallel child limit/i);
	expect(checkDispatchGuards({ ...base, totalTokens: 2_000_000 })).toMatch(/Token budget/i);
	expect(checkDispatchGuards({ ...base, requiredTools: ["read", "bash"] })).toMatch(
		/lacks required tools: bash/i,
	);

	const fullBot = makeBot({ permission: "full" });
	expect(effectivePermission(fullBot, 1, true)).toBe("full");
	expect(effectivePermission(fullBot, 1, false)).toBe("ask");
	expect(effectivePermission(fullBot, 2, true)).toBe("ask");
});

it("dispatches single, continue, and chain via pi-bots:session.spawn/v1 with progress details", async () => {
	writeFileSync(
		join(envState.bundledDir, "alpha.md"),
		"---\nid: alpha\nname: Alpha\ntools: read, grep\npermission: full\n---\nAlpha",
	);
	writeFileSync(join(envState.bundledDir, "beta.md"), "---\nid: beta\nname: Beta\ntools: read\n---\nBeta");

	const host = createFakeHost({ cwd: envState.projectDir });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});
	const spawned: Array<{ botId: string; permission: string; continueRunId?: string }> = [];
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
		const req = p as {
			botId: string;
			permission: string;
			continueRunId?: string;
			runContext: { sessionId: string };
			reply: (v: unknown) => void;
		};
		spawned.push({ botId: req.botId, permission: req.permission, continueRunId: req.continueRunId });
		let lastPrompt = "";
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async (text: string) => {
					lastPrompt = text;
					await reportSuccess(host.pi, req.runContext.sessionId, `Done by ${req.botId}`);
				},
				getLastAssistantText: () => `Done by ${req.botId}: ${lastPrompt.slice(0, 30)}`,
				getTokenUsage: () => 120,
			},
		});
	});

	const subagent = must(host.tools.get("subagent"), "subagent");
	const updates: unknown[] = [];
	const single = await subagent.execute(
		"c1",
		{ bot: "alpha", task: "Check", brief: VALID_BRIEF },
		new AbortController().signal,
		(u) => updates.push(u.details),
		host.ctx,
	);
	const details = single.details as {
		runId: string;
		from: string;
		to: string;
		depth: number;
		status: string;
	};
	expect(details).toMatchObject({ from: "main", to: "alpha", depth: 1, status: "completed" });
	expect(updates.length).toBeGreaterThanOrEqual(2);
	expect(spawned[0].permission).toBe("full");
	expect(readRunRecord(details.runId, envState.agentDir)?.tokenUsage).toBe(120);

	await subagent.execute(
		"c2",
		{ bot: "alpha", task: "Follow up", brief: VALID_BRIEF, continue: details.runId },
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(spawned[1].continueRunId).toBe(details.runId);
});

it("dispatches chain mode sequentially", async () => {
	writeFileSync(
		join(envState.bundledDir, "alpha.md"),
		"---\nid: alpha\nname: Alpha\ntools: read\n---\nAlpha",
	);
	writeFileSync(join(envState.bundledDir, "beta.md"), "---\nid: beta\nname: Beta\ntools: read\n---\nBeta");
	const host = createFakeHost({ cwd: envState.projectDir });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
		const req = p as { botId: string; runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => reportSuccess(host.pi, req.runContext.sessionId, `Done by ${req.botId}`),
				getLastAssistantText: () => `Done by ${req.botId}`,
			},
		});
	});
	const chain = await must(host.tools.get("subagent")).execute(
		"c3",
		{
			mode: "chain",
			tasks: [
				{ bot: "alpha", task: "S1", brief: VALID_BRIEF },
				{ bot: "beta", task: "S2", brief: VALID_BRIEF },
			],
		},
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(chain.content[0].type === "text" && chain.content[0].text).toContain("Done by beta");
});

it("reports conflict on duplicate subagent and cleans up RunContext on failure", async () => {
	const conflictHost = createFakeHost({ cwd: envState.projectDir, extraTools: ["subagent"] });
	piBots(conflictHost.pi);
	await conflictHost.emitHook("session_start", {});
	await conflictHost.emitHook("agent_settled", {});
	expect(conflictHost.notifications.some((n) => n.text.includes("Tool name conflict"))).toBe(true);
	await expect(
		must(conflictHost.tools.get("subagent")).execute(
			"c",
			{ bot: "alpha", task: "hi" },
			new AbortController().signal,
			undefined,
			conflictHost.ctx,
		),
	).rejects.toThrow(/Tool name conflict/i);

	writeFileSync(join(envState.bundledDir, "failbot.md"), "---\nid: failbot\nname: FailBot\n---\nFail");
	const host = createFakeHost({ cwd: envState.projectDir });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
		const req = p as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => {
					throw new Error("boom");
				},
			},
		});
	});
	const failed = await must(host.tools.get("subagent")).execute(
		"err",
		{ bot: "failbot", task: "fail", brief: VALID_BRIEF },
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(failed.isError).toBe(true);
	expect((failed.details as { outcome: string }).outcome).toBe("failed");
	expect(getRuntimeState().runContexts.size).toBe(0);
});

it("enforces maxParallelPerParent and maxPairRounds across root parallel/chain batches", async () => {
	writeFileSync(
		join(envState.bundledDir, "alpha.md"),
		"---\nid: alpha\nname: Alpha\ntools: read\n---\nAlpha",
	);
	const host = createFakeHost({ cwd: envState.projectDir });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
		const req = p as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => {
					await new Promise((r) => setTimeout(r, 25));
					await reportSuccess(host.pi, req.runContext.sessionId, "Done");
				},
				getLastAssistantText: () => "ok",
			},
		});
	});

	const subagent = must(host.tools.get("subagent"));
	const parRes = (await subagent.execute(
		"par-over",
		{
			mode: "parallel",
			tasks: [
				{ bot: "alpha", task: "1", brief: VALID_BRIEF },
				{ bot: "alpha", task: "2", brief: VALID_BRIEF },
				{ bot: "alpha", task: "3", brief: VALID_BRIEF },
				{ bot: "alpha", task: "4", brief: VALID_BRIEF },
			],
		},
		new AbortController().signal,
		undefined,
		host.ctx,
	)) as { details: { runs: Array<{ status: string; error?: string }> } };
	expect(parRes.details.runs.filter((r) => r.status === "completed")).toHaveLength(2);
	const parFailed = parRes.details.runs.filter((r) => r.status === "failed");
	expect(parFailed).toHaveLength(2);
	for (const item of parFailed) {
		expect(item.error).toMatch(/Rework round limit|Parallel child limit/i);
	}

	await expect(
		subagent.execute(
			"chain-over",
			{
				mode: "chain",
				tasks: [
					{ bot: "alpha", task: "r1", brief: VALID_BRIEF },
					{ bot: "alpha", task: "r2", brief: VALID_BRIEF },
					{ bot: "alpha", task: "r3", brief: VALID_BRIEF },
				],
			},
			new AbortController().signal,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/Rework round limit/i);
});

it("forwards child usage via pi.appendUsage and guards invalid or throwing sources", async () => {
	writeFileSync(join(envState.bundledDir, "alpha.md"), "---\nid: alpha\nname: Alpha\ntools: read\n---\nA");
	const rec = {
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 120,
			output: 80,
			cacheRead: 20,
			cacheWrite: 10,
			totalTokens: 230,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		},
	};
	let usageSeq = 0;
	const run = async (onAppend?: (entry: unknown) => void, getUsageRecord = () => rec) => {
		const host = createFakeHost({ cwd: envState.projectDir, sessionId: `usage-sess-${++usageSeq}` });
		if (onAppend) (host.pi as { appendUsage?: (entry: unknown) => void }).appendUsage = onAppend;
		piBots(host.pi);
		host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
			(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
		});
		host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
			const req = p as { runContext: { sessionId: string }; reply: (v: unknown) => void };
			req.reply({
				session: {
					sessionId: req.runContext.sessionId,
					prompt: async () => reportSuccess(host.pi, req.runContext.sessionId, "Done"),
					getLastAssistantText: () => "ok",
					getTokenUsage: () => 230,
					getUsageRecord,
				},
			});
		});
		const args = { bot: "alpha", task: "Check usage", brief: VALID_BRIEF };
		const res = await must(host.tools.get("subagent")).execute(
			"u",
			args,
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		return (res.details as { status: string }).status;
	};
	const appended: unknown[] = [];
	const push = (entry: unknown) => appended.push(entry);
	const bad = { ...rec, usage: { ...rec.usage, input: Number.NaN, totalTokens: Infinity } };
	const boom = () => {
		throw new Error("boom");
	};
	expect(await run(push)).toBe("completed");
	expect(appended).toEqual([{ kind: "subagent", ...rec, note: "alpha" }]);
	expect(await run(push, () => bad)).toBe("completed");
	expect(await run(push, boom)).toBe("completed");
	expect(await run(boom)).toBe("completed");
	expect(await run()).toBe("completed");
	expect(appended).toHaveLength(1);
});
