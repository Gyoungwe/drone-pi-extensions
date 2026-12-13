import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BOT_EVENTS, MEMORY_CONTEXT_BRAND, MEMORY_CONTEXT_TOPIC, requestSingle } from "../src/events.js";
import piBots from "../src/index.js";
import piBotsReadOnly from "../src/index.readonly.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import {
	findLatestReviewHandoff,
	getPiBotsPaths,
	listHandoffs,
	readBotRoster,
	verifyHandoffFiles,
} from "../src/store.js";
import type { BotDefinition, HandoffQueryResult } from "../src/types.js";
import { DEFAULT_RUN_BUDGET } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";

const envState = {
	workDir: "",
	agentDir: "",
	projectDir: "",
	bundledDir: "",
	prev: undefined as string | undefined,
};

function makeReviewBot(): BotDefinition {
	return {
		id: "review",
		idDerived: false,
		name: "Mantis",
		description: "Reviewer",
		tools: ["read", "grep"],
		skills: [],
		extensions: [],
		mcpServers: [],
		memory: "project",
		memoryAccess: { project: "readwrite", global: "off" },
		permission: "ask",
		calls: [],
		schedule: [],
		enabled: true,
		prompt: "Review",
		sourceKind: "bundled",
		sourcePath: "/bundled/review.md",
		sha256: "rev",
		bundled: true,
		bundledVerified: true,
	};
}

beforeEach(() => {
	resetRuntimeStateForTests();
	envState.workDir = mkdtempSync(join(tmpdir(), "pi-bots-ho-"));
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

it("answers pi-core:memory.context with branded identity once and clamps review to read-only", async () => {
	const host = createFakeHost({ cwd: envState.projectDir, sessionId: "sess-main" });
	piBots(host.pi);
	piBotsReadOnly(host.pi);
	await host.emitHook("session_start", {});

	const replies: unknown[] = [];
	host.pi.events.emit(MEMORY_CONTEXT_TOPIC, {
		v: 1,
		sessionId: "sess-main",
		cwd: envState.projectDir,
		reply: (v: unknown) => replies.push(v),
	});
	expect(replies.length).toBe(1);
	expect((replies[0] as Record<string | symbol, unknown>)[MEMORY_CONTEXT_BRAND]).toBe(true);
	expect((replies[0] as Record<string, unknown>).author).toBe("bot:main");

	getRuntimeState().runContexts.set("sess-review", {
		runId: "run-rev-1",
		rootRunId: "root-1",
		sessionId: "sess-review",
		parentSessionId: "sess-main",
		botId: "review",
		bot: makeReviewBot(),
		callChain: ["main", "review"],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: true,
		cwd: envState.projectDir,
		budget: DEFAULT_RUN_BUDGET,
	});
	const revReplies: unknown[] = [];
	host.pi.events.emit(MEMORY_CONTEXT_TOPIC, {
		v: 1,
		sessionId: "sess-review",
		cwd: envState.projectDir,
		reply: (v: unknown) => revReplies.push(v),
	});
	expect(revReplies.length).toBe(1);
	expect(revReplies[0]).toMatchObject({
		v: 1,
		author: "bot:review",
		access: { project: "read", global: "off" },
	});
});

it("writes handoff_report with evidence filtering, unsigned query, and sha256 mutation detection", async () => {
	const targetFile = join(envState.projectDir, "result.txt");
	writeFileSync(targetFile, "original analysis output");
	const childHost = createFakeHost({ cwd: envState.projectDir, sessionId: "sess-child-rev" });
	getRuntimeState().runContexts.set("sess-child-rev", {
		runId: "run-rev-9",
		rootRunId: "root-9",
		sessionId: "sess-child-rev",
		parentSessionId: "sess-main",
		botId: "review",
		bot: makeReviewBot(),
		callChain: ["main", "review"],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: true,
		cwd: envState.projectDir,
		budget: DEFAULT_RUN_BUDGET,
	});
	piBotsReadOnly(childHost.pi);
	await childHost.emitHook("session_start", {});

	expect(childHost.tools.has("bot_report")).toBe(true);
	expect(childHost.tools.has("bot_reply")).toBe(true);
	expect(childHost.tools.has("handoff_report")).toBe(false);
	expect(childHost.tools.has("contact_supervisor")).toBe(false);
	expect(childHost.tools.has("subagent")).toBe(false);
	expect(
		(await childHost.emitHook("tool_call", { toolName: "write", input: { path: "x.txt" } }))[0],
	).toMatchObject({ block: true });

	const res = await must(childHost.tools.get("bot_report")).execute(
		"ho-1",
		{
			outcome: "succeeded",
			verdict: "pass",
			summary: "Verified analysis output",
			evidence: [{ path: "result.txt", lineStart: 1, quote: "original" }],
			findings: [
				{ message: "OK", evidence: [{ path: "result.txt" }] },
				{ message: "No proof", evidence: [] },
			],
			reviewed_files: ["result.txt"],
		},
		new AbortController().signal,
		undefined,
		childHost.ctx,
	);
	expect(res.details).toMatchObject({
		verdict: "pass",
		isReview: true,
		signed: false,
		droppedWithoutEvidence: 1,
	});

	const query1 = await requestSingle<HandoffQueryResult>(childHost.pi.events, BOT_EVENTS.handoffQuery, {
		filePath: targetFile,
	});
	expect(query1.value).toMatchObject({ found: true, signed: false, filesUnchanged: true, note: "未签名" });

	writeFileSync(targetFile, "tampered output");
	const latest = must(findLatestReviewHandoff({ filePath: targetFile }, envState.agentDir));
	expect(verifyHandoffFiles(latest).filesUnchanged).toBe(false);
	expect(listHandoffs({ runId: "run-rev-9" }, envState.agentDir).length).toBe(1);
	expect(getPiBotsPaths(envState.agentDir).itemsFile).toContain("pi-bots/items.json");
});

it("handles /bot use, /bot run, store readBotRoster, and handoff_candidates adoption", async () => {
	writeFileSync(
		join(envState.bundledDir, "lit.md"),
		"---\nid: literature\nname: Dragonfly\ntools: read, grep\nmemory: project\n---\nLit role.",
	);
	writeFileSync(
		join(envState.bundledDir, "scout.md"),
		"---\nid: scout\nname: Scout\ntools: read\n---\nScout role.",
	);
	const host = createFakeHost({ cwd: envState.projectDir, sessionId: "sess-cmd" });
	piBots(host.pi);
	await host.emitHook("session_start", {});
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});

	const botCmd = must(host.commands.get("bot"));
	await botCmd.handler("use literature", host.ctx);
	expect(host.entries.some((e) => e.customType === "pi-bots:identity")).toBe(true);
	const sections: Record<string, string> = {};
	const promptCustom = await host.emitHook("before_agent_start", {
		type: "before_agent_start",
		messageType: "custom",
		message: { customType: "test", content: "wake" },
		systemPrompt: "BASE",
		systemPromptOptions: { sections },
	});
	expect(promptCustom[0]).toBeUndefined();
	expect(sections["pi-bots"]).toContain("Lit role.");

	host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
		const req = p as { runContext: { sessionId: string }; reply: (v: unknown) => void };
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => undefined,
				getLastAssistantText: () => "Channel ok",
			},
		});
	});
	await botCmd.handler("run scout --source channel Check papers", host.ctx);
	expect((host.messages.at(-1) as { content: string }).content).toContain("来源：频道");

	const roster = readBotRoster({
		cwd: envState.projectDir,
		projectTrusted: true,
		agentDir: envState.agentDir,
		extraBundledDirs: [envState.bundledDir],
	});
	expect(roster.find((b) => b.id === "literature")?.name).toBe("Dragonfly");
});

async function seedCandidateHandoff(
	host: ReturnType<typeof createFakeHost>,
	bot: BotDefinition,
): Promise<void> {
	const childHost = createFakeHost({
		cwd: envState.projectDir,
		sessionId: "sess-c2",
		events: host.pi.events,
	});
	getRuntimeState().runContexts.set("sess-c2", {
		runId: "run-cand-1",
		rootRunId: "root-c",
		sessionId: "sess-c2",
		parentSessionId: "sess-cmd",
		botId: bot.id,
		bot,
		callChain: ["main", bot.id],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: true,
		cwd: envState.projectDir,
		budget: DEFAULT_RUN_BUDGET,
	});
	piBotsReadOnly(childHost.pi);
	await childHost.emitHook("session_start", {});
	await must(childHost.tools.get("bot_report")).execute(
		"h-cand",
		{
			outcome: "succeeded",
			verdict: "pass",
			summary: "Found",
			evidence: [{ path: "p.pdf" }],
			candidates: [{ id: "c1", kind: "note", title: "Note", summary: "Save" }],
		},
		new AbortController().signal,
		undefined,
		childHost.ctx,
	);
}

it("confirms and adopts handoff_candidates or errors when unclaimed", async () => {
	writeFileSync(
		join(envState.bundledDir, "lit.md"),
		"---\nid: literature\nname: Dragonfly\ntools: read\n---\nLit",
	);
	const roster = readBotRoster({
		cwd: envState.projectDir,
		projectTrusted: true,
		agentDir: envState.agentDir,
		extraBundledDirs: [envState.bundledDir],
	});
	const host = createFakeHost({ cwd: envState.projectDir, sessionId: "sess-cmd" });
	piBots(host.pi);
	await host.emitHook("session_start", {});
	await seedCandidateHandoff(host, roster[0]);

	const candTool = must(host.tools.get("handoff_candidates"));
	host.confirmResults.push(true);
	await expect(
		candTool.execute(
			"cand-1",
			{ runId: "run-cand-1", action: "review" },
			new AbortController().signal,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/No handler claimed/);
	host.pi.events.on(BOT_EVENTS.candidateAdopt, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ adopted: true, message: "Saved" });
	});
	host.confirmResults.push(true);
	const adopted = await candTool.execute(
		"cand-2",
		{ runId: "run-cand-1", action: "review" },
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(adopted.details).toMatchObject({
		action: "review",
		outcomes: [{ candidateId: "c1", status: "adopted" }],
	});
});
