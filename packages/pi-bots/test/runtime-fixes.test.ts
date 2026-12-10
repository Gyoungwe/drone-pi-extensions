import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import piBotsReadOnly from "../src/index.readonly.js";
import { saveChildReceipt } from "../src/runtime/completion-gate.js";
import { resolveEffectiveBrief, validateBrief } from "../src/runtime/guards.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readRunRecord } from "../src/store/runs.js";
import { readWait, readWaits } from "../src/store/waits.js";
import type { BotDefinition, WaitRecord } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";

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
	envState.workDir = mkdtempSync(join(tmpdir(), "pi-bots-t790a-"));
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

describe("T790a Fix 1: child session error stopReason sets failed status", () => {
	it("marks run failed when child session ends with stopReason=error", async () => {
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
					prompt: async () => undefined,
					getLastAssistantText: () => "",
					getLastStopReason: () => "error",
					getLastErrorMessage: () => "Provider rate limit exceeded",
					getTokenUsage: () => 42,
				},
			});
		});

		const updates: Array<{ status: string }> = [];
		const subagent = must(host.tools.get("subagent"), "subagent");
		const result = await subagent.execute(
			"e1",
			{
				bot: "alpha",
				task: "Run check",
				playbook: "result-review",
			},
			new AbortController().signal,
			(u) => updates.push(u.details as { status: string }),
			host.ctx,
		);
		const details = result.details as { runId: string; status: string };
		expect(details.status).toBe("failed");
		expect(result.content[0].type === "text" && result.content[0].text).toContain(
			"Provider rate limit exceeded",
		);
		expect(updates.at(-1)?.status).toBe("failed");

		const saved = must(readRunRecord(details.runId, envState.agentDir), "saved run");
		expect(saved.status).toBe("failed");
		expect(saved.summary).toBe("Provider rate limit exceeded");
	});
});

function setupReviewHost(prompts: string[]) {
	writeFileSync(
		join(envState.bundledDir, "review.md"),
		"---\nid: review\nname: Review\ntools: read\n---\nReview",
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
				prompt: async (text: string) => {
					prompts.push(text);
					await saveChildReceipt(host.pi, req.runContext.sessionId, {
						outcome: "succeeded",
						verdict: "pass",
						summary: "Looks good",
					});
				},
				getLastAssistantText: () => "Looks good",
			},
		});
	});
	return host;
}

describe("T790a Fix 2: validateBrief exemptions for continue and playbook", () => {
	it("preserves 2-arg validation and allows continue or playbook without full brief", () => {
		const bot = makeBot({ id: "review", idDerived: false });
		expect(validateBrief(bot, undefined)).toMatch(/requires a complete brief/i);
		expect(validateBrief(bot, undefined, { continueRunId: "run-123" })).toBeUndefined();
		expect(validateBrief(bot, undefined, { playbook: "result-review" })).toBeUndefined();
		expect(validateBrief(bot, { goal: "Custom" }, { playbook: "result-review" })).toBeUndefined();
	});

	it("dispatches continue without brief and synthesizes brief for playbook", async () => {
		const prompts: string[] = [];
		const host = setupReviewHost(prompts);
		const subagent = must(host.tools.get("subagent"), "subagent");
		const first = await subagent.execute(
			"pb-1",
			{
				bot: "review",
				task: "Review DE results",
				playbook: "result-review",
				review_files: ["results/de.tsv", "scripts/run.R"],
				brief: { goal: "Verify DE table integrity" },
			},
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		const firstDetails = first.details as { runId: string; status: string };
		expect(firstDetails.status).toBe("completed");
		expect(prompts[0]).toContain("Goal: Verify DE table integrity");
		expect(prompts[0]).toContain("Scope: results/de.tsv, scripts/run.R");
		expect(prompts[0]).toContain("Acceptance: Follow playbook result-review");
		const firstRun = must(readRunRecord(firstDetails.runId, envState.agentDir), "firstRun");
		expect(firstRun.brief?.goal).toBe("Verify DE table integrity");
		expect(firstRun.brief?.scope).toBe("results/de.tsv, scripts/run.R");

		const followUp = await subagent.execute(
			"cont-1",
			{ bot: "review", task: "Also check p-value histogram", continue: firstDetails.runId },
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		expect((followUp.details as { status: string }).status).toBe("completed");

		await expect(
			subagent.execute(
				"fresh-no-brief",
				{ bot: "review", task: "Fresh without brief or playbook" },
				new AbortController().signal,
				undefined,
				host.ctx,
			),
		).rejects.toThrow(/requires a complete brief/i);
	});
});

async function setupWaitHost() {
	const host = createFakeHost({ cwd: envState.projectDir });
	piBots(host.pi);
	await host.emitHook("session_start", {});
	const changedEvents: Array<{ action: string; waitId?: string; wait: WaitRecord }> = [];
	const triggeredEvents: Array<{ wait: WaitRecord; topic: string }> = [];
	host.pi.events.on(BOT_EVENTS.waitChanged, (p) =>
		changedEvents.push(p as { action: string; waitId?: string; wait: WaitRecord }),
	);
	host.pi.events.on(BOT_EVENTS.waitTriggered, (p) =>
		triggeredEvents.push(p as { wait: WaitRecord; topic: string }),
	);
	return { host, changedEvents, triggeredEvents };
}

describe("T790a Fix 3: bot_wait projectDir, deadline_expired, /wait cancel", () => {
	it("persists projectDir and settles wait.deadline_expired once", async () => {
		const { host, changedEvents, triggeredEvents } = await setupWaitHost();
		const waitTool = must(host.tools.get("bot_wait"), "bot_wait");
		const created = await waitTool.execute(
			"w-1",
			{
				action: "create",
				botId: "review",
				projectId: "proj-alpha",
				deadlineAt: "2030-01-01T00:00:00.000Z",
				prompt: "Check deadline",
			},
			undefined,
			undefined,
			host.ctx,
		);
		const wait1 = (created.details as { wait: WaitRecord }).wait;
		expect(wait1.projectDir).toBe(envState.projectDir);
		expect(changedEvents[0]?.waitId).toBe(wait1.id);
		expect(
			readWaits({ projectId: "proj-alpha", projectDir: envState.projectDir }, envState.agentDir),
		).toHaveLength(1);
		expect(readWaits({ projectDir: "/other/dir" }, envState.agentDir)).toHaveLength(0);

		const deadlineEvent = {
			v: 1,
			topic: "wait.deadline_expired",
			payload: { waitId: wait1.id },
		};
		host.pi.events.emit(BOT_EVENTS.eventEmit, deadlineEvent);
		expect(triggeredEvents).toHaveLength(1);
		expect(triggeredEvents[0].topic).toBe("wait.deadline_expired");
		expect(triggeredEvents[0].wait.status).toBe("fired");
		expect(triggeredEvents[0].wait.firedReason).toBe("deadline-expired");
		expect(readWait(wait1.id, envState.agentDir)?.status).toBe("fired");

		host.pi.events.emit(BOT_EVENTS.eventEmit, deadlineEvent);
		expect(triggeredEvents).toHaveLength(1);
	});

	it("supports custom projectDir and /wait cancel", async () => {
		const { host, changedEvents } = await setupWaitHost();
		const waitTool = must(host.tools.get("bot_wait"), "bot_wait");
		const created2 = await waitTool.execute(
			"w-2",
			{
				action: "create",
				botId: "review",
				projectDir: "/custom/project",
				deadlineAt: "2030-01-02T00:00:00.000Z",
				prompt: "Cancel me",
			},
			undefined,
			undefined,
			host.ctx,
		);
		const wait2 = (created2.details as { wait: WaitRecord }).wait;
		expect(wait2.projectDir).toBe("/custom/project");

		const waitCmd = must(host.commands.get("wait"), "/wait");
		await waitCmd.handler(`cancel ${wait2.id}`, host.ctx);
		expect(readWait(wait2.id, envState.agentDir)?.status).toBe("cancelled");
		const lastChanged = changedEvents.at(-1);
		expect(lastChanged).toMatchObject({ action: "cancel", waitId: wait2.id });
	});
});

describe("T790a Fix 3: readOnlyHint annotations", () => {
	it("sets full read-only annotations on bot_roster, item_list, and item_show only", () => {
		const host = createFakeHost({ cwd: envState.projectDir });
		piBots(host.pi);
		piBotsReadOnly(host.pi);

		const expectedReadOnly = {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		};
		expect(host.tools.get("bot_roster")?.annotations).toEqual(expectedReadOnly);
		expect(host.tools.get("item_list")?.annotations).toEqual(expectedReadOnly);
		expect(host.tools.get("item_show")?.annotations).toEqual(expectedReadOnly);
		expect(host.tools.get("item_open")?.annotations?.readOnlyHint).not.toBe(true);
		expect(host.tools.get("item_update")?.annotations?.readOnlyHint).not.toBe(true);
	});
});

describe("T790a review counterexamples: abort priority and partial brief on continue", () => {
	it("marks child session stopReason=aborted as aborted even with an error message", async () => {
		writeFileSync(join(envState.bundledDir, "beta.md"), "---\nid: beta\nname: Beta\ntools: read\n---\nBeta");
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
					prompt: async () => undefined,
					getLastAssistantText: () => "",
					getLastStopReason: () => "aborted",
					getLastErrorMessage: () => "Request was aborted",
				},
			});
		});
		const subagent = must(host.tools.get("subagent"), "subagent");
		const res = await subagent.execute(
			"ab-1",
			{ bot: "beta", task: "Cancelled internally", playbook: "result-review" },
			new AbortController().signal,
			undefined,
			host.ctx,
		);
		const details = res.details as { runId: string; status: string };
		expect(details.status).toBe("aborted");
		expect(readRunRecord(details.runId, envState.agentDir)?.status).toBe("aborted");
	});

	it("rejects whitespace-only continue/playbook and fills partial brief on continue without undefined", () => {
		const bot = makeBot({ id: "review", idDerived: false });
		expect(validateBrief(bot, undefined, { continueRunId: "   ", playbook: "   " })).toMatch(
			/requires a complete brief/i,
		);
		expect(resolveEffectiveBrief({}, { continueRunId: "run-42", task: "Follow up" })).toBeUndefined();
		const filled = resolveEffectiveBrief(
			{ goal: "Verify p-values" },
			{ continueRunId: "run-42", task: "Follow up" },
		);
		expect(filled).toBeDefined();
		expect(filled?.goal).toBe("Verify p-values");
		expect(filled?.scope).toContain("run-42");
		expect(filled?.acceptance).toBeTruthy();
		expect(filled?.verify).toBeTruthy();
		expect(filled?.report).toBeTruthy();
	});
});
