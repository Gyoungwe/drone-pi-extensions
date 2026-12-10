import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { saveChildReceipt } from "../src/runtime/completion-gate.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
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
	envState.workDir = mkdtempSync(join(tmpdir(), "pi-bots-t894-"));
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

function setupHost(
	botIds: string[],
	onSpawn: (
		botId: string,
		sessionId: string,
		pi: ReturnType<typeof createFakeHost>["pi"],
	) => Record<string, unknown>,
) {
	for (const id of botIds) {
		writeFileSync(
			join(envState.bundledDir, `${id}.md`),
			`---\nid: ${id}\nname: ${id}\ntools: read\n---\n${id}`,
		);
	}
	const host = createFakeHost({ cwd: envState.projectDir });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
		const req = p as { runContext: { sessionId: string; botId: string }; reply: (v: unknown) => void };
		req.reply({ session: onSpawn(req.runContext.botId, req.runContext.sessionId, host.pi) });
	});
	return host;
}

it("sets isError=true while preserving details when child fails with SSE stream error in single mode", async () => {
	const host = setupHost(["alpha"], (_botId, sessionId) => ({
		sessionId,
		prompt: async () => undefined,
		getLastAssistantText: () => "",
		getLastStopReason: () => "error",
		getLastErrorMessage: () => "Error reading response: malformed server-sent event JSON.",
		getTokenUsage: () => 10,
	}));

	const subagent = must(host.tools.get("subagent"), "subagent");
	const result = await subagent.execute(
		"sse-1",
		{ bot: "alpha", task: "Inspect paper", playbook: "result-review" },
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(result.isError).toBe(true);
	expect((result.details as { status: string }).status).toBe("failed");
	expect(result.content[0].type === "text" && result.content[0].text).toContain(
		"malformed server-sent event JSON",
	);
});

it("aborts remaining chain steps with isError=true when an earlier step fails", async () => {
	let spawnCount = 0;
	const host = setupHost(["alpha"], (_botId, sessionId) => {
		spawnCount += 1;
		return {
			sessionId,
			prompt: async () => undefined,
			getLastAssistantText: () => "",
			getLastStopReason: () => "error",
			getLastErrorMessage: () => "Error reading response: malformed server-sent event JSON.",
		};
	});

	const subagent = must(host.tools.get("subagent"), "subagent");
	const result = await subagent.execute(
		"chain-fail-1",
		{
			mode: "chain",
			tasks: [
				{ bot: "alpha", task: "Step 1", playbook: "result-review" },
				{ bot: "alpha", task: "Step 2", playbook: "result-review" },
			],
		},
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(spawnCount).toBe(1);
	expect(result.isError).toBe(true);
	const details = result.details as { mode: string; runs: Array<{ status: string }> };
	expect(details.mode).toBe("chain");
	expect(details.runs).toHaveLength(1);
	expect(details.runs[0]?.status).toBe("failed");
});

it("preserves prior completed steps and skips remaining steps when chain fails at step k", async () => {
	const spawned: string[] = [];
	const host = setupHost(["alpha", "beta", "gamma"], (botId, sessionId, pi) => {
		spawned.push(botId);
		const failed = botId === "beta";
		return {
			sessionId,
			prompt: async () => {
				if (!failed) {
					await saveChildReceipt(pi, sessionId, {
						outcome: "succeeded",
						verdict: "pass",
						summary: `${botId} done`,
					});
				}
			},
			getLastAssistantText: () => (failed ? "" : `${botId} done`),
			getLastStopReason: () => (failed ? "error" : "stop"),
			getLastErrorMessage: () => (failed ? "step 2 stream error" : undefined),
		};
	});

	const subagent = must(host.tools.get("subagent"), "subagent");
	const result = await subagent.execute(
		"chain-fail-step2",
		{
			mode: "chain",
			tasks: [
				{ bot: "alpha", task: "Step 1", playbook: "result-review" },
				{ bot: "beta", task: "Step 2", playbook: "result-review" },
				{ bot: "gamma", task: "Step 3", playbook: "result-review" },
			],
		},
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(spawned).toEqual(["alpha", "beta"]);
	expect(result.isError).toBe(true);
	const details = result.details as { mode: string; runs: Array<{ to: string; status: string }> };
	expect(details.mode).toBe("chain");
	expect(details.runs.map((r) => [r.to, r.status])).toEqual([
		["alpha", "completed"],
		["beta", "failed"],
	]);
});

it("stops chain immediately without running next step or reporting completed when a step is aborted", async () => {
	const spawned: string[] = [];
	const host = setupHost(["alpha", "beta"], (botId, sessionId) => {
		spawned.push(botId);
		return {
			sessionId,
			prompt: async () => undefined,
			getLastAssistantText: () => "",
			getLastStopReason: () => "aborted",
			getLastErrorMessage: () => "Request was aborted",
		};
	});

	const subagent = must(host.tools.get("subagent"), "subagent");
	const result = await subagent.execute(
		"chain-abort-1",
		{
			mode: "chain",
			tasks: [
				{ bot: "alpha", task: "Step 1", playbook: "result-review" },
				{ bot: "beta", task: "Step 2", playbook: "result-review" },
			],
		},
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(spawned).toEqual(["alpha"]);
	expect(result.isError).toBeUndefined();
	expect(result.content[0].type === "text" && result.content[0].text).toBe("Child session was aborted.");
	const details = result.details as { mode: string; runs: Array<{ status: string }> };
	expect(details.runs.map((r) => r.status)).toEqual(["aborted"]);
});

it("sets isError=true in parallel mode only when all runs fail", async () => {
	let failAll = true;
	const host = setupHost(["alpha", "beta"], (botId, sessionId, pi) => {
		const shouldFail = failAll || botId === "alpha";
		return {
			sessionId,
			prompt: async () => {
				if (!shouldFail) {
					await saveChildReceipt(pi, sessionId, {
						outcome: "succeeded",
						verdict: "pass",
						summary: "beta ok",
					});
				}
			},
			getLastAssistantText: () => (shouldFail ? "" : "beta ok"),
			getLastStopReason: () => (shouldFail ? "error" : "stop"),
			getLastErrorMessage: () =>
				shouldFail ? "Error reading response: malformed server-sent event JSON." : undefined,
		};
	});

	const subagent = must(host.tools.get("subagent"), "subagent");
	const parallelTasks = [
		{ bot: "alpha", task: "Task A", playbook: "result-review" },
		{ bot: "beta", task: "Task B", playbook: "result-review" },
	];
	const allFailedRes = await subagent.execute(
		"par-fail-1",
		{ mode: "parallel", tasks: parallelTasks },
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(allFailedRes.isError).toBe(true);
	expect((allFailedRes.details as { runs: Array<{ status: string }> }).runs.map((r) => r.status)).toEqual([
		"failed",
		"failed",
	]);

	failAll = false;
	const partialRes = await subagent.execute(
		"par-partial-1",
		{ mode: "parallel", tasks: parallelTasks },
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect((partialRes.details as { runs: Array<{ status: string }> }).runs.map((r) => r.status)).toEqual([
		"failed",
		"completed",
	]);
	expect(partialRes.isError).toBeUndefined();
});
