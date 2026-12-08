import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isWriteToolName, parseBotMarkdown } from "../src/definition.js";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { isAgentDirWriteBlocked, isReviewWriteBlocked } from "../src/runtime/guards.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import type { HandoffBrief } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";

const VALID_BRIEF: HandoffBrief = {
	goal: "Inspect module",
	scope: "src/",
	acceptance: "Report findings",
	verify: "Cite file paths",
	report: "Concise summary",
};

const KNOWLEDGE_WRITE_TOOLS = [
	"knowledge_cloud_sync",
	"knowledge_tidy_plan",
	"research_archive_explainer",
	"research_archive_topic",
	"research_delegate_knowledge",
	"research_loop",
	"research_maintain_knowledge",
	"research_propose_wiki_update",
	"research_update_topic",
] as const;

const envState = {
	workDir: "",
	agentDir: "",
	projectDir: "",
	bundledDir: "",
	prev: undefined as string | undefined,
};

beforeEach(() => {
	resetRuntimeStateForTests();
	envState.workDir = mkdtempSync(join(tmpdir(), "pi-bots-t891-"));
	envState.agentDir = join(envState.workDir, "agent");
	envState.projectDir = join(envState.workDir, "project");
	envState.bundledDir = join(envState.workDir, "bundled");
	mkdirSync(join(envState.agentDir, "agents"), { recursive: true });
	mkdirSync(join(envState.projectDir, ".pi", "agents"), { recursive: true });
	mkdirSync(envState.bundledDir, { recursive: true });
	envState.prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = envState.agentDir;
});

afterEach(() => {
	if (envState.prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prev;
	rmSync(envState.workDir, { recursive: true, force: true });
});

describe("T891 pi-bots write-tool and agent-dir guards", () => {
	it("treats all 6 pi-knowledge write tools as write tools and strips them from review bot", () => {
		for (const tool of KNOWLEDGE_WRITE_TOOLS) {
			expect(isWriteToolName(tool), tool).toBe(true);
			expect(isReviewWriteBlocked(tool), tool).toMatch(/Blocked: review bot/i);
		}
		const bot = parseBotMarkdown(
			`---\nid: review\nname: Review\ntools: read, ${KNOWLEDGE_WRITE_TOOLS.join(", ")}\n---\nReview`,
			{ sourcePath: "/bundled/review.md", sourceKind: "bundled" },
		);
		expect(bot.tools).toEqual(["read"]);
	});

	it("blocks segmented cd/shell bypasses targeting .pi/agents or user agents dir", () => {
		const blockedCommands = [
			"cd .pi && touch agents/evil.md",
			"cd ~/.pi/agent && echo hi > agents/evil.md",
			"cd .pi/agent; rm agents/review.md",
			"pushd .pi && cp /tmp/x agents/new.md",
			`cd ${envState.agentDir} && touch agents/evil.md`,
			"touch .pi/agen''ts/evil.md",
			"Set-Content .pi/agents/evil.md hi",
		];
		for (const command of blockedCommands) {
			const tool = command.startsWith("Set-Content") ? "powershell" : "bash";
			expect(
				isAgentDirWriteBlocked(tool, { command }, envState.projectDir, envState.agentDir),
				command,
			).toMatch(/Blocked:/i);
		}
		// When cwd is already inside .pi, direct agents/ write must also be blocked
		expect(
			isAgentDirWriteBlocked(
				"bash",
				{ command: "touch agents/evil.md" },
				join(envState.projectDir, ".pi"),
				envState.agentDir,
			),
		).toMatch(/Blocked:/i);
		// Read-only inspection and unrelated writes stay allowed (no false positive on .pi-bar)
		expect(
			isAgentDirWriteBlocked("bash", { command: "ls .pi/agents" }, envState.projectDir, envState.agentDir),
		).toBeUndefined();
		expect(
			isAgentDirWriteBlocked(
				"bash",
				{ command: "node script.mjs foo.pi-bar agents" },
				envState.projectDir,
				envState.agentDir,
			),
		).toBeUndefined();
		expect(
			isAgentDirWriteBlocked(
				"bash",
				{ command: "echo hi > notes.md" },
				envState.projectDir,
				envState.agentDir,
			),
		).toBeUndefined();
	});
});

describe("T891 pi-bots dispatch slot rollback and abort race", () => {
	it("rolls back dispatch reservations when acquireSlot rejects", async () => {
		writeFileSync(join(envState.bundledDir, "alpha.md"), "---\nid: alpha\nname: Alpha\ntools: read\n---\nA");
		const host = createFakeHost({ cwd: envState.projectDir });
		piBots(host.pi);
		host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
			(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
		});
		host.pi.events.on(BOT_EVENTS.slot, (p) => {
			(p as { reply: (v: unknown) => void }).reply(Promise.reject(new Error("slot backend crashed")));
		});

		const subagent = must(host.tools.get("subagent"), "subagent");
		await expect(
			subagent.execute(
				"slot-fail",
				{ bot: "alpha", task: "Check", brief: VALID_BRIEF },
				new AbortController().signal,
				undefined,
				host.ctx,
			),
		).rejects.toThrow(/slot backend crashed/i);

		const state = getRuntimeState();
		const parentId = host.ctx.sessionManager.getSessionId();
		expect(state.activeByParent.get(parentId) ?? 0).toBe(0);
		for (const counters of state.rootCounters.values()) {
			expect(counters.totalRuns).toBe(0);
			expect(counters.activeByParent.get(parentId) ?? 0).toBe(0);
			expect(counters.pairRounds.get("main->alpha") ?? 0).toBe(0);
		}
	});

	it("aborts and disposes child session without calling prompt when signal aborts during spawnChildSession", async () => {
		writeFileSync(join(envState.bundledDir, "alpha.md"), "---\nid: alpha\nname: Alpha\ntools: read\n---\nA");
		const host = createFakeHost({ cwd: envState.projectDir });
		piBots(host.pi);
		host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
			(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
		});

		const controller = new AbortController();
		const promptSpy = vi.fn(async () => undefined);
		const disposeSpy = vi.fn(async () => undefined);
		host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
			const req = p as { runContext: { sessionId: string }; reply: (v: unknown) => void };
			req.reply(
				new Promise((resolve) => {
					setTimeout(() => {
						controller.abort();
						resolve({
							session: {
								sessionId: req.runContext.sessionId,
								prompt: promptSpy,
								dispose: disposeSpy,
								getLastAssistantText: () => "",
							},
						});
					}, 10);
				}),
			);
		});

		const subagent = must(host.tools.get("subagent"), "subagent");
		await expect(
			subagent.execute(
				"abort-race",
				{ bot: "alpha", task: "Check", brief: VALID_BRIEF },
				controller.signal,
				undefined,
				host.ctx,
			),
		).rejects.toThrow(/abort/i);

		expect(promptSpy).not.toHaveBeenCalled();
		expect(disposeSpy).toHaveBeenCalledTimes(1);
	});
});

it("T891: releases slot and skips spawn when signal is already aborted", async () => {
	writeFileSync(join(envState.bundledDir, "alpha.md"), "---\nid: alpha\nname: Alpha\ntools: read\n---\nA");
	const host = createFakeHost({ cwd: envState.projectDir });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});
	const slotActions: string[] = [];
	host.pi.events.on(BOT_EVENTS.slot, (p) => {
		const req = p as { action?: string; reply: (v: unknown) => void };
		slotActions.push(String(req.action));
		req.reply(req.action === "acquire" ? { granted: true, leaseId: "lease-1" } : { released: true });
	});
	const spawnSpy = vi.fn();
	host.pi.events.on(BOT_EVENTS.sessionSpawn, spawnSpy);

	const subagent = must(host.tools.get("subagent"), "subagent");
	const preAborted = new AbortController();
	preAborted.abort();
	await expect(
		subagent.execute(
			"pre-aborted",
			{ bot: "alpha", task: "Check", brief: VALID_BRIEF },
			preAborted.signal,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/abort/i);
	expect(spawnSpy).not.toHaveBeenCalled();
	expect(slotActions).toEqual(["acquire", "release"]);
	expect(getRuntimeState().activeByParent.get(host.ctx.sessionManager.getSessionId()) ?? 0).toBe(0);
});
