import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildSwarmCoordinatorPrompt } from "../src/commands/swarm-prompt.js";
import { BOT_EVENTS } from "../src/events.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { createEphemeralMemberSync } from "../src/swarm/swarm-board-db.js";
import { computePlanHash } from "../src/swarm/ticket-schema.js";
import { makeBotReportDoneTool } from "../src/tools/bot-receipt-tools.js";
import { makeSubagentTool } from "../src/tools/subagent.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import type { BotDefinition, RunContext } from "../src/types.js";
import { createFakeHost, type FakeHost } from "./fake-host.js";

const tempDirs: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-bots-ephemeral-"));
	tempDirs.push(dir);
	return dir;
}

function wireMockChildHost(host: FakeHost, dir: string, approvalCalls: string[]): void {
	const reportDoneTool = makeBotReportDoneTool(host.pi);
	host.pi.events.on(BOT_EVENTS.approvalConfirm, (raw) => {
		const ev = raw as { botId?: string; reply?: (v: unknown) => void };
		approvalCalls.push(ev.botId ?? "");
		ev.reply?.({ approved: false, reason: "Static bot requires approval" });
	});
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const ev = raw as { botId?: string; reply?: (v: unknown) => void };
		const childSessionId = `child-sess-${ev.botId ?? "x"}`;
		ev.reply?.({
			session: {
				sessionId: childSessionId,
				prompt: async () => {
					const childHost = createFakeHost({ cwd: dir, sessionId: childSessionId });
					await reportDoneTool.execute(
						"rep-1",
						{ outcome: "done", summary: "BUSCO completed: C:98.4%" },
						undefined,
						undefined,
						childHost.ctx,
					);
				},
				getLastAssistantText: () => "BUSCO completed: C:98.4%",
				dispose: async () => undefined,
			},
		});
	});
}

function seedEphemeralTestEnv(dir: string): string {
	const agentDir = join(dir, "agent-home");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	writeFileSync(
		join(agentDir, "agents", "static-bot.md"),
		"---\nid: static-bot\nname: Static Bot\n---\nStatic\n",
		"utf8",
	);
	const db = openPlanDb({ agentDir });
	const now = "2026-12-17T00:00:00.000Z";
	db.createPlan(
		{
			planId: "plan-eph",
			swarmId: "swarm-eph",
			title: "Ephemeral",
			planHash: computePlanHash([]),
			status: "active",
			rootBudgetLimit: 50000,
			rootBudgetUsed: 0,
			createdAt: now,
			updatedAt: now,
		},
		[],
	);
	db.close();
	return agentDir;
}

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
});

afterEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("builds an in-memory ephemeral BotDefinition with minimal tools, permission=ask, and calls=[]", () => {
	const dir = makeTempDir();
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1" });
	const ro = buildEphemeralBotDefinition({
		ephemeralRole: { id: "blind-verifier", name: "Blind Verifier", brief: "Audit outputs read-only." },
		ctx: host.ctx,
	});
	expect(ro.bot.sourceKind).toBe("ephemeral");
	expect(ro.bot.sourcePath).toBe("ephemeral://blind-verifier");
	expect(ro.bot.permission).toBe("ask");
	expect(ro.bot.calls).toEqual([]);
	expect(ro.bot.capabilities).toEqual({ exec: false, egress: false });
	expect(ro.bot.tools).toEqual(["read", "grep", "find", "ls", "research_plan", "bot_report"]);

	const execOnly = buildEphemeralBotDefinition({
		ephemeralRole: {
			id: "busco-qc",
			name: "BUSCO QC",
			brief: "Run BUSCO.",
			capabilities: { exec: true, egress: false },
		},
		ctx: host.ctx,
	});
	expect(execOnly.bot.tools).toEqual([
		"read",
		"grep",
		"find",
		"ls",
		"research_plan",
		"bot_report",
		"edit",
		"write",
		"bash",
	]);
});

it("monotonically clamps capabilities to caller and rejects child/tainted/reserved slugs", () => {
	const dir = makeTempDir();
	const rootHost = createFakeHost({ cwd: dir, sessionId: "sess-main-1" });
	const baseBot = buildEphemeralBotDefinition({
		ephemeralRole: { id: "helper-1", name: "Helper", brief: "work" },
		ctx: rootHost.ctx,
	}).bot;
	const restrictedBot: BotDefinition = {
		...baseBot,
		id: "main",
		capabilities: { exec: true, egress: false },
	};
	getRuntimeState().sessionIdentities.set("sess-main-1", {
		botId: "main",
		bot: restrictedBot,
		isChild: false,
	});
	const clamped = buildEphemeralBotDefinition({
		ephemeralRole: {
			id: "downloader",
			name: "DL",
			brief: "Fetch.",
			capabilities: { exec: true, egress: true },
		},
		ctx: rootHost.ctx,
	});
	expect(clamped.capabilities).toEqual({ exec: true, egress: false });
	expect(clamped.bot.tools).not.toContain("fetch_content");

	const childHost = createFakeHost({ cwd: dir, sessionId: "sess-child-1" });
	const runCtx: RunContext = {
		runId: "run-1",
		dispatchId: "disp-1",
		rootRunId: "root-1",
		sessionId: "sess-child-1",
		parentSessionId: "sess-main-1",
		botId: "helper-1",
		bot: baseBot,
		callChain: ["main", "helper-1"],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: true,
		cwd: dir,
		budget: { maxDepth: 3, maxTotalRuns: 12, maxParallelPerParent: 3, maxPairRounds: 2, maxTokens: 100000 },
	};
	getRuntimeState().runContexts.set("sess-child-1", runCtx);
	expect(() =>
		buildEphemeralBotDefinition({
			ephemeralRole: { id: "nested-1", name: "N", brief: "x" },
			ctx: childHost.ctx,
		}),
	).toThrow(/child\/subagent/i);
	expect(() =>
		buildEphemeralBotDefinition({
			ephemeralRole: { id: "coordinator", name: "C", brief: "x" },
			ctx: rootHost.ctx,
		}),
	).toThrow(/Invalid swarm memberId/i);
});

it("dispatches ephemeralRole without writing to agents/, syncs PlanDb, and keeps ensureBotApproved for static bots", async () => {
	const dir = makeTempDir();
	const agentDir = seedEphemeralTestEnv(dir);
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1", hasUI: false });
	const approvalCalls: string[] = [];
	wireMockChildHost(host, dir, approvalCalls);
	const subagentTool = makeSubagentTool(host.pi, {
		ephemeralMemberSync: createEphemeralMemberSync(agentDir),
	});

	await expect(
		subagentTool.execute(
			"t-static",
			{
				bot: "static-bot",
				task: "Run",
				brief: { goal: "g", scope: "s", acceptance: "a", verify: "v", report: "r" },
			},
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/Static bot requires approval/i);
	expect(approvalCalls).toEqual(["static-bot"]);

	await subagentTool.execute(
		"t-eph",
		{
			ephemeralRole: {
				id: "busco-qc",
				name: "BUSCO QC Worker",
				brief: "Own runs/busco/.",
				capabilities: { exec: true, egress: false },
				planId: "plan-eph",
			},
			task: "Run BUSCO",
			waitMode: "sync",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect(approvalCalls).toEqual(["static-bot"]);
	expect(existsSync(join(agentDir, "agents", "busco-qc.md"))).toBe(false);
	expect(readdirSync(join(agentDir, "agents"))).toEqual(["static-bot.md"]);

	const dbCheck = openPlanDb({ agentDir });
	try {
		const member = dbCheck.getMember("plan-eph", "busco-qc");
		expect(member?.ephemeral).toBe(true);
		expect(member?.status).toBe("done");
		expect(
			dbCheck.listBoardPosts("plan-eph").some((p) => p.authorId === "busco-qc" && p.kind === "handoff"),
		).toBe(true);
	} finally {
		dbCheck.close();
	}
});

it("upgraded /swarm coordinator prompt instructs dynamic ephemeral roles and Swarm Board usage", () => {
	const prompt = buildSwarmCoordinatorPrompt({ goal: "Assemble and QC genome", bots: [] });
	expect(prompt).toContain("spawn_member");
	expect(prompt).toContain("ephemeralRole");
	expect(prompt).toContain("post_board");
	expect(prompt).toContain("@busco-qc");
	expect(prompt).toContain("未揭盲盲审");
});
