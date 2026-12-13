import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import piBotsReadOnly from "../src/index.readonly.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import {
	listArmedWaits,
	parseBotMarkdown,
	readItem,
	readItems,
	readWaits,
	VersionConflictError,
} from "../src/store.js";
import { makeContactSupervisorTool } from "../src/tools/child-tools.js";
import type { BotProposalDetails, ItemRecord, WaitRecord } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";

const TEST_ROOT = "/tmp/T781/items-waits-propose";

function makeTempEnv(tag: string) {
	const dir = join(TEST_ROOT, `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
	const homeDir = join(dir, "home");
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return { dir, homeDir, agentDir, cwd };
}

const envState = {
	prevAgentDir: process.env.PI_CODING_AGENT_DIR,
	prevHome: process.env.HOME,
	tempDir: "",
	agentDir: "",
	cwd: "",
};

beforeEach(() => {
	resetRuntimeStateForTests();
	const env = makeTempEnv("suite");
	envState.tempDir = env.dir;
	envState.agentDir = env.agentDir;
	envState.cwd = env.cwd;
	process.env.HOME = env.homeDir;
	process.env.PI_CODING_AGENT_DIR = envState.agentDir;
});

afterEach(() => {
	if (envState.prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prevAgentDir;
	if (envState.prevHome === undefined) delete process.env.HOME;
	else process.env.HOME = envState.prevHome;
	if (envState.tempDir) rmSync(envState.tempDir, { recursive: true, force: true });
});

async function openAndAnswerItem(host: ReturnType<typeof createFakeHost>) {
	const itemOpen = must(host.tools.get("item_open"), "item_open");
	const itemUpdate = must(host.tools.get("item_update"), "item_update");
	const itemNote = must(host.tools.get("item_note"), "item_note");

	const opened = await itemOpen.execute(
		"call-1",
		{
			title: "RNA-seq DE verification",
			doneMeans: "Review bot signs off on DE table",
			projectId: "proj-1",
			linkedSessions: ["sess-main-1"],
		},
		undefined,
		undefined,
		host.ctx,
	);
	const created = (opened.details as { item: ItemRecord }).item;
	expect(created.version).toBe(1);
	expect(created.status).toBe("in_progress");

	const updated = await itemUpdate.execute(
		"call-2",
		{
			id: created.id,
			expectedVersion: 1,
			status: "needs_you",
			asks: [{ question: "Which normalization method?", options: ["DESeq2", "edgeR"], recommended: 1 }],
			linkArtifact: "results/de.tsv",
		},
		undefined,
		undefined,
		host.ctx,
	);
	const v2 = (updated.details as { item: ItemRecord }).item;
	expect(v2.version).toBe(2);
	expect(v2.status).toBe("needs_you");
	expect(v2.asks).toHaveLength(1);

	await expect(
		itemUpdate.execute(
			"call-3",
			{ id: created.id, expectedVersion: 1, status: "waiting", waitingOn: "cluster" },
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(VersionConflictError);

	const noted = await itemNote.execute(
		"call-4",
		{ id: created.id, text: "Queued for human choice", author: "analysis" },
		undefined,
		undefined,
		host.ctx,
	);
	expect((noted.details as { item: ItemRecord }).item.version).toBe(3);
	return created;
}

describe("B3 Items lifecycle and read-only guard", () => {
	it("manages items lifecycle with optimistic locking, /item answer, and store read-only access", async () => {
		const host = createFakeHost({ cwd: envState.cwd });
		piBots(host.pi);
		piBotsReadOnly(host.pi);
		await host.emitHook("session_start", {});

		const created = await openAndAnswerItem(host);
		const itemClose = must(host.tools.get("item_close"), "item_close");
		const itemList = must(host.tools.get("item_list"), "item_list");
		const itemShow = must(host.tools.get("item_show"), "item_show");

		const answeredEvents: Array<Record<string, unknown>> = [];
		host.pi.events.on(BOT_EVENTS.itemAnswered, (payload) => {
			answeredEvents.push(payload as Record<string, unknown>);
		});
		const itemCmd = must(host.commands.get("item"), "/item");
		await itemCmd.handler(`answer ${created.id} 1`, host.ctx);
		expect(answeredEvents).toHaveLength(1);
		expect(answeredEvents[0].answer).toBe("DESeq2");
		expect(answeredEvents[0].status).toBe("in_progress");

		const fromStore = must(readItem(created.id, envState.agentDir), "readItem");
		expect(fromStore.status).toBe("in_progress");
		expect(fromStore.version).toBe(4);
		expect(fromStore.asks[0].answer).toBe("DESeq2");
		expect(readItems({ projectId: "proj-1" }, envState.agentDir)).toHaveLength(1);

		const listed = await itemList.execute("call-5", { projectId: "proj-1" }, undefined, undefined, host.ctx);
		expect((listed.details as { count: number }).count).toBe(1);
		const shown = await itemShow.execute("call-6", { id: created.id }, undefined, undefined, host.ctx);
		expect((shown.details as { found: boolean }).found).toBe(true);

		await expect(
			itemClose.execute(
				"call-7",
				{ id: created.id, expectedVersion: 3, outcome: "done" },
				undefined,
				undefined,
				host.ctx,
			),
		).rejects.toThrow(VersionConflictError);
		const closed = await itemClose.execute(
			"call-8",
			{ id: created.id, expectedVersion: 4, outcome: "done", reason: "Verified" },
			undefined,
			undefined,
			host.ctx,
		);
		expect((closed.details as { item: ItemRecord }).item.status).toBe("done");
		expect(readItems({ projectId: "proj-1" }, envState.agentDir)).toHaveLength(0);
		expect(readItems({ projectId: "proj-1", includeClosed: true }, envState.agentDir)).toHaveLength(1);
	});

	it("read-only entry never registers item write tools or bot_propose", async () => {
		const roHost = createFakeHost({ cwd: envState.cwd, sessionId: "sess-ro-1" });
		piBotsReadOnly(roHost.pi);
		await roHost.emitHook("session_start", {});

		expect([...roHost.tools.keys()].sort()).toEqual(["bot_roster", "item_list", "item_show"]);
		expect(roHost.tools.has("item_open")).toBe(false);
		expect(roHost.tools.has("item_update")).toBe(false);
		expect(roHost.tools.has("item_close")).toBe(false);
		expect(roHost.tools.has("bot_propose")).toBe(false);
	});
});

describe("B3 Headless supervisor degradation", () => {
	it("degrades headless contact_supervisor need_decision into an Item needs_you ask", async () => {
		const childHost = createFakeHost({ cwd: envState.cwd, sessionId: "sess-child-headless", hasUI: false });
		getRuntimeState().runContexts.set("sess-child-headless", {
			runId: "run-headless-1",
			rootRunId: "run-headless-1",
			sessionId: "sess-child-headless",
			parentSessionId: "sess-parent",
			botId: "analysis",
			bot: parseBotMarkdown("---\nname: Analysis\nid: analysis\n---\nRun analysis.\n", {
				sourcePath: join(envState.agentDir, "agents", "analysis.md"),
				sourceKind: "bundled",
			}),
			callChain: ["main", "analysis"],
			depth: 1,
			round: 1,
			effectivePermission: "ask",
			parentHasUser: false,
			cwd: envState.cwd,
			budget: {
				maxDepth: 3,
				maxTotalRuns: 12,
				maxParallelPerParent: 3,
				maxPairRounds: 2,
				maxTokens: 500_000,
			},
		});
		piBotsReadOnly(childHost.pi);
		await childHost.emitHook("session_start", {});

		const contact = makeContactSupervisorTool(childHost.pi);
		const res = await contact.execute(
			"call-cs-1",
			{ kind: "need_decision", message: "Approve batch correction?", options: ["Yes", "No"] },
			undefined,
			undefined,
			childHost.ctx,
		);
		const details = res.details as { blocked: boolean; itemId: string };
		expect(details.blocked).toBe(true);
		const saved = must(readItem(details.itemId, envState.agentDir), "headless item");
		expect(saved.status).toBe("needs_you");
		expect(saved.asks[0].question).toBe("Approve batch correction?");
		expect(saved.asks[0].options).toEqual(["Yes", "No"]);
	});
});

describe("B3 One-shot waits", () => {
	it("fires a one-shot wait exactly once on matching handoff.completed event", async () => {
		const host = createFakeHost({ cwd: envState.cwd });
		piBots(host.pi);
		await host.emitHook("session_start", {});

		const changedEvents: unknown[] = [];
		const triggeredEvents: Array<{ wait: WaitRecord; topic: string }> = [];
		host.pi.events.on(BOT_EVENTS.waitChanged, (p) => changedEvents.push(p));
		host.pi.events.on(BOT_EVENTS.waitTriggered, (p) =>
			triggeredEvents.push(p as { wait: WaitRecord; topic: string }),
		);

		const waitTool = must(host.tools.get("bot_wait"), "bot_wait");
		const created = await waitTool.execute(
			"w-1",
			{
				action: "create",
				botId: "review",
				eventTopic: "handoff.completed",
				matchFilter: { toBotId: "analysis", verdict: "pass" },
				prompt: "Review completed analysis handoff",
			},
			undefined,
			undefined,
			host.ctx,
		);
		const wait = (created.details as { wait: WaitRecord }).wait;
		expect(wait.once).toBe(true);
		expect(wait.status).toBe("armed");
		expect(changedEvents).toHaveLength(1);
		expect(listArmedWaits(envState.agentDir)).toHaveLength(1);

		host.pi.events.emit(BOT_EVENTS.eventEmit, {
			v: 1,
			topic: "handoff.completed",
			payload: { handoffId: "ho-1", runId: "r-1", toBotId: "analysis", verdict: "issue" },
		});
		expect(triggeredEvents).toHaveLength(0);
		expect(listArmedWaits(envState.agentDir)).toHaveLength(1);

		host.pi.events.emit(BOT_EVENTS.eventEmit, {
			v: 1,
			topic: "handoff.completed",
			payload: { handoffId: "ho-2", runId: "r-2", toBotId: "analysis", verdict: "pass" },
		});
		expect(triggeredEvents).toHaveLength(1);
		expect(triggeredEvents[0].wait.id).toBe(wait.id);
		expect(triggeredEvents[0].wait.status).toBe("fired");
		expect(listArmedWaits(envState.agentDir)).toHaveLength(0);
		expect(readWaits({ status: "fired" }, envState.agentDir)).toHaveLength(1);

		host.pi.events.emit(BOT_EVENTS.eventEmit, {
			v: 1,
			topic: "handoff.completed",
			payload: { handoffId: "ho-2", runId: "r-2", toBotId: "analysis", verdict: "pass" },
		});
		expect(triggeredEvents).toHaveLength(1);
	});
});

describe("B4 bot_propose", () => {
	it("bot_propose never writes to disk and flags protected IDs", async () => {
		const host = createFakeHost({ cwd: envState.cwd, hasUI: true });
		piBots(host.pi);
		await host.emitHook("session_start", {});

		const propose = must(host.tools.get("bot_propose"), "bot_propose");
		const propRes = await propose.execute(
			"p-1",
			{
				id: "bio-stats",
				name: "Bio Stats",
				description: "Statistical checks for assays",
				tools: ["read", "grep"],
				body: "Verify p-values and multiple testing corrections.",
			},
			undefined,
			undefined,
			host.ctx,
		);
		const details = propRes.details as BotProposalDetails;
		expect(details.kind).toBe("bot-proposal");
		expect(details.conflicts).toEqual([]);
		expect(existsSync(details.targetPath)).toBe(false);

		const mainProp = await propose.execute(
			"p-2",
			{ id: "main", name: "Fake Main", description: "bad", body: "hijack" },
			undefined,
			undefined,
			host.ctx,
		);
		expect((mainProp.details as BotProposalDetails).conflicts.length).toBeGreaterThan(0);
	});
});

describe("B4 /bot create guards", () => {
	it("/bot create requires UI confirm, blocks protected IDs, and keeps write guard active", async () => {
		const host = createFakeHost({ cwd: envState.cwd, hasUI: true });
		piBots(host.pi);
		await host.emitHook("session_start", {});
		const targetPath = join(envState.agentDir, "agents", "bio-stats.md");
		const botCmd = must(host.commands.get("bot"), "/bot");

		const headlessHost = createFakeHost({ cwd: envState.cwd, hasUI: false });
		piBots(headlessHost.pi);
		const headlessBotCmd = must(headlessHost.commands.get("bot"), "/bot headless");
		await headlessBotCmd.handler(
			`create ${JSON.stringify({ id: "bio-stats", name: "Bio Stats", description: "Stats", body: "Check stats." })}`,
			headlessHost.ctx,
		);
		expect(existsSync(targetPath)).toBe(false);

		host.confirmResults.push(true, true);
		await botCmd.handler(
			`create ${JSON.stringify({ id: "main", name: "Main", description: "bad", body: "no" })}`,
			host.ctx,
		);
		await botCmd.handler(
			`create ${JSON.stringify({ id: "review", name: "Review", description: "bad", body: "no" })}`,
			host.ctx,
		);
		expect(existsSync(join(envState.agentDir, "agents", "main.md"))).toBe(false);
		expect(existsSync(join(envState.agentDir, "agents", "review.md"))).toBe(false);

		host.confirmResults.splice(0, host.confirmResults.length, false);
		await botCmd.handler(
			`create ${JSON.stringify({ id: "bio-stats", name: "Bio Stats", description: "Stats", body: "Check stats." })}`,
			host.ctx,
		);
		expect(existsSync(targetPath)).toBe(false);

		host.confirmResults.push(true);
		await botCmd.handler(
			`create ${JSON.stringify({ id: "bio-stats", name: "Bio Stats", description: "Stats", body: "Check stats." })}`,
			host.ctx,
		);
		expect(existsSync(targetPath)).toBe(true);
		expect(readFileSync(targetPath, "utf8")).toContain("id: bio-stats");

		const guardResults = await host.emitHook("tool_call", {
			toolName: "write",
			input: { path: join(envState.agentDir, "agents", "rogue.md"), content: "rogue" },
		});
		expect(guardResults.some((r) => (r as { block?: boolean } | undefined)?.block === true)).toBe(true);
	});
});
