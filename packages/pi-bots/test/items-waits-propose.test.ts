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

describe("B3/B4 Items, Waits, bot_propose, and /bot create", () => {
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevHome = process.env.HOME;
	let tempDir = "";
	let agentDir = "";
	let cwd = "";

	beforeEach(() => {
		resetRuntimeStateForTests();
		const env = makeTempEnv("suite");
		tempDir = env.dir;
		agentDir = env.agentDir;
		cwd = env.cwd;
		process.env.HOME = env.homeDir;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("manages items lifecycle with optimistic locking, /item answer, and store read-only access", async () => {
		const host = createFakeHost({ cwd });
		piBots(host.pi);
		piBotsReadOnly(host.pi);
		await host.emitHook("session_start", {});

		const itemOpen = must(host.tools.get("item_open"), "item_open");
		const itemUpdate = must(host.tools.get("item_update"), "item_update");
		const itemNote = must(host.tools.get("item_note"), "item_note");
		const itemClose = must(host.tools.get("item_close"), "item_close");
		const itemList = must(host.tools.get("item_list"), "item_list");
		const itemShow = must(host.tools.get("item_show"), "item_show");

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

		// Update to needs_you with asks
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

		// Stale expectedVersion throws VersionConflictError
		await expect(
			itemUpdate.execute(
				"call-3",
				{ id: created.id, expectedVersion: 1, status: "waiting", waitingOn: "cluster" },
				undefined,
				undefined,
				host.ctx,
			),
		).rejects.toThrow(VersionConflictError);

		// Append note increments version to 3
		const noted = await itemNote.execute(
			"call-4",
			{ id: created.id, text: "Queued for human choice", author: "analysis" },
			undefined,
			undefined,
			host.ctx,
		);
		expect((noted.details as { item: ItemRecord }).item.version).toBe(3);

		// /item answer <id> 1 resolves option 1, transitions needs_you -> in_progress, emits pi-bots:item.answered/v1
		const answeredEvents: Array<Record<string, unknown>> = [];
		host.pi.events.on(BOT_EVENTS.itemAnswered, (payload) => {
			answeredEvents.push(payload as Record<string, unknown>);
		});
		const itemCmd = must(host.commands.get("item"), "/item");
		await itemCmd.handler(`answer ${created.id} 1`, host.ctx);
		expect(answeredEvents).toHaveLength(1);
		expect(answeredEvents[0].answer).toBe("DESeq2");
		expect(answeredEvents[0].status).toBe("in_progress");

		// Verify store read-only access
		const fromStore = must(readItem(created.id, agentDir), "readItem");
		expect(fromStore.status).toBe("in_progress");
		expect(fromStore.version).toBe(4);
		expect(fromStore.asks[0].answer).toBe("DESeq2");
		expect(readItems({ projectId: "proj-1" }, agentDir)).toHaveLength(1);

		// Verify read-only item_list & item_show tools
		const listed = await itemList.execute("call-5", { projectId: "proj-1" }, undefined, undefined, host.ctx);
		expect((listed.details as { count: number }).count).toBe(1);
		const shown = await itemShow.execute("call-6", { id: created.id }, undefined, undefined, host.ctx);
		expect((shown.details as { found: boolean }).found).toBe(true);

		// Close with stale version fails, then succeeds with version 4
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
		expect(readItems({ projectId: "proj-1" }, agentDir)).toHaveLength(0);
		expect(readItems({ projectId: "proj-1", includeClosed: true }, agentDir)).toHaveLength(1);
	});

	it("read-only entry never registers item write tools or bot_propose", async () => {
		const roHost = createFakeHost({ cwd, sessionId: "sess-ro-1" });
		piBotsReadOnly(roHost.pi);
		await roHost.emitHook("session_start", {});

		expect([...roHost.tools.keys()].sort()).toEqual(["bot_roster", "item_list", "item_show"]);
		expect(roHost.tools.has("item_open")).toBe(false);
		expect(roHost.tools.has("item_update")).toBe(false);
		expect(roHost.tools.has("item_close")).toBe(false);
		expect(roHost.tools.has("bot_propose")).toBe(false);
	});

	it("degrades headless contact_supervisor need_decision into an Item needs_you ask", async () => {
		const childHost = createFakeHost({ cwd, sessionId: "sess-child-headless", hasUI: false });
		getRuntimeState().runContexts.set("sess-child-headless", {
			runId: "run-headless-1",
			rootRunId: "run-headless-1",
			sessionId: "sess-child-headless",
			parentSessionId: "sess-parent",
			botId: "analysis",
			bot: parseBotMarkdown("---\nname: Analysis\nid: analysis\n---\nRun analysis.\n", {
				sourcePath: join(agentDir, "agents", "analysis.md"),
				sourceKind: "bundled",
			}),
			callChain: ["main", "analysis"],
			depth: 1,
			round: 1,
			effectivePermission: "ask",
			parentHasUser: false,
			cwd,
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

		const contact = must(childHost.tools.get("contact_supervisor"), "contact_supervisor");
		const res = await contact.execute(
			"call-cs-1",
			{ kind: "need_decision", message: "Approve batch correction?", options: ["Yes", "No"] },
			undefined,
			undefined,
			childHost.ctx,
		);
		const details = res.details as { blocked: boolean; itemId: string };
		expect(details.blocked).toBe(true);
		const saved = must(readItem(details.itemId, agentDir), "headless item");
		expect(saved.status).toBe("needs_you");
		expect(saved.asks[0].question).toBe("Approve batch correction?");
		expect(saved.asks[0].options).toEqual(["Yes", "No"]);
	});

	it("fires a one-shot wait exactly once on matching handoff.completed event", async () => {
		const host = createFakeHost({ cwd });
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
		expect(listArmedWaits(agentDir)).toHaveLength(1);

		// Non-matching event does not trigger
		host.pi.events.emit(BOT_EVENTS.eventEmit, {
			v: 1,
			topic: "handoff.completed",
			payload: { handoffId: "ho-1", runId: "r-1", toBotId: "analysis", verdict: "issue" },
		});
		expect(triggeredEvents).toHaveLength(0);
		expect(listArmedWaits(agentDir)).toHaveLength(1);

		// Matching event triggers once
		host.pi.events.emit(BOT_EVENTS.eventEmit, {
			v: 1,
			topic: "handoff.completed",
			payload: { handoffId: "ho-2", runId: "r-2", toBotId: "analysis", verdict: "pass" },
		});
		expect(triggeredEvents).toHaveLength(1);
		expect(triggeredEvents[0].wait.id).toBe(wait.id);
		expect(triggeredEvents[0].wait.status).toBe("fired");
		expect(listArmedWaits(agentDir)).toHaveLength(0);
		expect(readWaits({ status: "fired" }, agentDir)).toHaveLength(1);

		// Emitting the exact same matching event a second time MUST NOT re-trigger
		host.pi.events.emit(BOT_EVENTS.eventEmit, {
			v: 1,
			topic: "handoff.completed",
			payload: { handoffId: "ho-2", runId: "r-2", toBotId: "analysis", verdict: "pass" },
		});
		expect(triggeredEvents).toHaveLength(1);
	});

	it("bot_propose never writes to disk, /bot create requires UI confirm & blocks protected IDs, and write guard stays active", async () => {
		const host = createFakeHost({ cwd, hasUI: true });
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

		// Protected IDs flag conflicts in bot_propose
		const mainProp = await propose.execute(
			"p-2",
			{ id: "main", name: "Fake Main", description: "bad", body: "hijack" },
			undefined,
			undefined,
			host.ctx,
		);
		expect((mainProp.details as BotProposalDetails).conflicts.length).toBeGreaterThan(0);

		const botCmd = must(host.commands.get("bot"), "/bot");

		// /bot create without UI is refused (fail-closed)
		const headlessHost = createFakeHost({ cwd, hasUI: false });
		piBots(headlessHost.pi);
		const headlessBotCmd = must(headlessHost.commands.get("bot"), "/bot headless");
		await headlessBotCmd.handler(
			`create ${JSON.stringify({ id: "bio-stats", name: "Bio Stats", description: "Stats", body: "Check stats." })}`,
			headlessHost.ctx,
		);
		expect(existsSync(details.targetPath)).toBe(false);

		// /bot create refuses protected IDs main / review even with UI confirm=true
		host.confirmResults.push(true, true);
		await botCmd.handler(
			`create ${JSON.stringify({ id: "main", name: "Main", description: "bad", body: "no" })}`,
			host.ctx,
		);
		await botCmd.handler(
			`create ${JSON.stringify({ id: "review", name: "Review", description: "bad", body: "no" })}`,
			host.ctx,
		);
		expect(existsSync(join(agentDir, "agents", "main.md"))).toBe(false);
		expect(existsSync(join(agentDir, "agents", "review.md"))).toBe(false);

		// /bot create writes file only after user confirmation
		host.confirmResults.splice(0, host.confirmResults.length, false);
		await botCmd.handler(
			`create ${JSON.stringify({ id: "bio-stats", name: "Bio Stats", description: "Stats", body: "Check stats." })}`,
			host.ctx,
		);
		expect(existsSync(details.targetPath)).toBe(false);

		host.confirmResults.push(true);
		await botCmd.handler(
			`create ${JSON.stringify({ id: "bio-stats", name: "Bio Stats", description: "Stats", body: "Check stats." })}`,
			host.ctx,
		);
		expect(existsSync(details.targetPath)).toBe(true);
		const written = readFileSync(details.targetPath, "utf8");
		expect(written).toContain("id: bio-stats");

		// Model direct write tool to agents/ is STILL blocked by tool_call guard
		const guardResults = await host.emitHook("tool_call", {
			toolName: "write",
			input: { path: join(agentDir, "agents", "rogue.md"), content: "rogue" },
		});
		expect(guardResults.some((r) => (r as { block?: boolean } | undefined)?.block === true)).toBe(true);
	});
});
