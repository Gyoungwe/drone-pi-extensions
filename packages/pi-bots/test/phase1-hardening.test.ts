import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test } from "vitest";
import { isWriteToolName, parseBotMarkdown } from "../src/definition.js";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import piBotsReadOnly from "../src/index.readonly.js";
import {
	buildChildPackageSpecs,
	buildChildSettingsInit,
	filterChildExtensions,
	needsWritableChildExtensions,
	pickChildMcpServers,
} from "../src/runtime/child-extensions.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { buildBotProposalDraft, renderBotProposalMarkdown } from "../src/tools/propose.js";
import { createFakeHost, must } from "./fake-host.js";

const envState = {
	workDir: "",
	agentDir: "",
	projectDir: "",
	bundledDir: "",
	prevAgentDir: undefined as string | undefined,
};

beforeEach(() => {
	resetRuntimeStateForTests();
	envState.workDir = mkdtempSync(join(tmpdir(), "pi-bots-t810a-"));
	envState.agentDir = join(envState.workDir, "agent");
	envState.projectDir = join(envState.workDir, "project");
	envState.bundledDir = join(envState.workDir, "bundled");
	mkdirSync(join(envState.agentDir, "agents"), { recursive: true });
	mkdirSync(envState.projectDir, { recursive: true });
	mkdirSync(envState.bundledDir, { recursive: true });
	envState.prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = envState.agentDir;
});

afterEach(() => {
	if (envState.prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prevAgentDir;
	rmSync(envState.workDir, { recursive: true, force: true });
});

test("B4: parses mcp-servers and mcpServers from bot frontmatter and defaults to []", () => {
	const kebab = parseBotMarkdown("---\nid: bio\nname: Bio\nmcp-servers: [pubmed, ncbi-eutils]\n---\nBio", {
		sourcePath: "/agents/bio.md",
		sourceKind: "user",
	});
	expect(kebab.mcpServers).toEqual(["pubmed", "ncbi-eutils"]);

	const camel = parseBotMarkdown("---\nid: lit\nname: Lit\nmcpServers: zotero, crossref\n---\nLit", {
		sourcePath: "/agents/lit.md",
		sourceKind: "user",
	});
	expect(camel.mcpServers).toEqual(["zotero", "crossref"]);

	const none = parseBotMarkdown("---\nid: plain\nname: Plain\n---\nPlain", {
		sourcePath: "/agents/plain.md",
		sourceKind: "user",
	});
	expect(none.mcpServers).toEqual([]);
});

test("B4: serializes mcp-servers in bot_propose and /bot create round-trip", async () => {
	const { draft } = buildBotProposalDraft(
		{
			id: "bio-mcp",
			name: "Bio MCP",
			description: "Runs MCP queries",
			mcpServers: ["pubmed", "ensembl"],
			body: "Use MCP servers carefully.",
		},
		new Set(),
		new Set(),
	);
	expect(draft.mcpServers).toEqual(["pubmed", "ensembl"]);
	const markdown = renderBotProposalMarkdown(draft);
	expect(markdown).toContain("mcp-servers: [pubmed, ensembl]");
	expect(
		parseBotMarkdown(markdown, { sourcePath: "/agents/bio-mcp.md", sourceKind: "user" }).mcpServers,
	).toEqual(["pubmed", "ensembl"]);

	const host = createFakeHost({ cwd: envState.projectDir });
	piBots(host.pi);
	const botCmd = must(host.commands.get("bot"), "/bot command");
	const payload = JSON.stringify({
		id: "bio-created",
		name: "Bio Created",
		description: "Created via command",
		mcpServers: ["pubmed"],
		body: "Body",
	});
	await botCmd.handler(`create ${payload}`, host.ctx);
	expect(readFileSync(join(envState.agentDir, "agents", "bio-created.md"), "utf8")).toContain(
		"mcp-servers: [pubmed]",
	);
});

test("B4: forwards bot.mcpServers on BOT_EVENTS.sessionSpawn", async () => {
	writeFileSync(
		join(envState.bundledDir, "analysis.md"),
		"---\nid: analysis\nname: Analysis\ntools: [read, bio_environment]\nmcp-servers: [pubmed, blast]\n---\nRun analysis",
	);
	const host = createFakeHost({ cwd: envState.projectDir });
	piBots(host.pi);
	host.pi.events.on(BOT_EVENTS.agentsDirs, (p) => {
		(p as { reply: (v: unknown) => void }).reply({ dirs: [envState.bundledDir] });
	});
	let capturedMcpServers: string[] | undefined;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (p) => {
		const req = p as {
			mcpServers?: string[];
			runContext: { sessionId: string };
			reply: (v: unknown) => void;
		};
		capturedMcpServers = req.mcpServers;
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => undefined,
				getLastAssistantText: () => "done",
				getTokenUsage: () => 10,
			},
		});
	});

	const subagent = must(host.tools.get("subagent"), "subagent");
	await subagent.execute(
		"call-1",
		{ bot: "analysis", task: "Inspect env", playbook: "analysis-run" },
		new AbortController().signal,
		undefined,
		host.ctx,
	);
	expect(capturedMcpServers).toEqual(["pubmed", "blast"]);
});

test("B1: classifies bio_environment as a write tool and strips it from review bots", () => {
	expect(isWriteToolName("bio_environment")).toBe(true);
	const review = parseBotMarkdown(
		"---\nid: review\nname: Review\ntools: [read, grep, bio_environment, analysis_run]\n---\nReview",
		{ sourcePath: "/agents/review.md", sourceKind: "bundled", bundled: true },
	);
	expect(review.tools).toEqual(["read", "grep"]);
});

test("B1: loads full extensions for writable bots and keeps readonly-only isolation for review/readonly", () => {
	const analysisBot = {
		id: "analysis",
		tools: ["read", "bio_environment", "analysis_run"],
		extensions: ["@gyoungwe/pi-bio", "@gyoungwe/pi-core"],
		mcpServers: ["pubmed"],
	};
	const reviewBot = {
		id: "review",
		tools: ["read", "grep", "*"],
		extensions: ["@gyoungwe/pi-bio"],
		mcpServers: [],
	};
	const readonlyBot = {
		id: "literature",
		tools: ["read", "grep", "find"],
		extensions: ["@gyoungwe/pi-research"],
		mcpServers: ["crossref"],
	};

	expect(needsWritableChildExtensions(analysisBot)).toBe(true);
	expect(needsWritableChildExtensions(reviewBot)).toBe(false);
	expect(needsWritableChildExtensions(readonlyBot)).toBe(false);

	expect(buildChildPackageSpecs(analysisBot)).toEqual([
		{ source: "@gyoungwe/pi-bio" },
		{ source: "@gyoungwe/pi-core" },
	]);
	expect(buildChildPackageSpecs(reviewBot)).toEqual([
		{ source: "@gyoungwe/pi-bio", extensions: ["**/*.readonly.*"] },
	]);
	expect(buildChildPackageSpecs(readonlyBot)).toEqual([
		{ source: "@gyoungwe/pi-research", extensions: ["**/*.readonly.*"] },
	]);

	const sampleExts = [
		{ path: "<inline:drone-host>" },
		{ path: "/pkg/dist/index.mjs", resolvedPath: "/pkg/dist/index.mjs" },
		{ path: "/pkg/dist/index.readonly.mjs", resolvedPath: "/pkg/dist/index.readonly.mjs" },
	];
	expect(filterChildExtensions(sampleExts, true)).toHaveLength(3);
	expect(filterChildExtensions(sampleExts, false).map((e) => e.path)).toEqual([
		"<inline:drone-host>",
		"/pkg/dist/index.readonly.mjs",
	]);
});

test("B1/B4: picks only declared mcpServers subset from parent settings for native child sessions", () => {
	const parentSettings = {
		mcpServers: {
			pubmed: { command: "pubmed-mcp" },
			zotero: { command: "zotero-mcp" },
		},
	};
	expect(pickChildMcpServers(parentSettings, ["pubmed", "missing"])).toEqual({
		pubmed: { command: "pubmed-mcp" },
	});
	expect(pickChildMcpServers(parentSettings, [])).toBeUndefined();

	const init = buildChildSettingsInit(
		{
			id: "analysis",
			tools: ["read", "analysis_run"],
			extensions: ["@gyoungwe/pi-bio"],
			mcpServers: ["pubmed"],
		},
		parentSettings,
	);
	expect(init).toEqual({
		packages: [{ source: "@gyoungwe/pi-bio" }],
		mcpServers: { pubmed: { command: "pubmed-mcp" } },
	});
});

test("B6: marks core dispatch/handoff tools direct and low-frequency ledger tools deferred", async () => {
	const host = createFakeHost({ cwd: envState.projectDir, sessionId: "child-sess-1" });
	piBots(host.pi);
	piBotsReadOnly(host.pi);
	getRuntimeState().runContexts.set("child-sess-1", {
		runId: "run-1",
		rootRunId: "run-1",
		sessionId: "child-sess-1",
		parentSessionId: "parent-1",
		botId: "analysis",
		bot: parseBotMarkdown("---\nid: analysis\nname: Analysis\ntools: [read, analysis_run]\n---\nRun", {
			sourcePath: "/agents/analysis.md",
			sourceKind: "bundled",
		}),
		callChain: ["main", "analysis"],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: true,
		cwd: envState.projectDir,
		budget: { maxDepth: 3, maxTotalRuns: 12, maxParallelPerParent: 3, maxPairRounds: 2, maxTokens: 500_000 },
	});
	await host.emitHook("session_start", { type: "session_start" });

	for (const name of ["subagent", "subagent_control", "bot_send", "bot_reply", "bot_report"]) {
		const tool = must(host.tools.get(name), name);
		expect(tool.exposure).toBe("direct");
		expect(tool.namespace?.name).toBe("pi-bots");
	}
	const deferred = [
		"bot_roster",
		"handoff_candidates",
		"item_open",
		"item_update",
		"item_note",
		"item_close",
		"item_list",
		"item_show",
		"bot_wait",
		"bot_propose",
	];
	for (const name of deferred) {
		const tool = must(host.tools.get(name), name);
		expect(tool.exposure).toBe("deferred");
		expect(tool.namespace?.name).toBe("pi-bots");
		expect(tool.annotations).toBeDefined();
	}
});

test("review counterexamples: readonly bots with memory_save, Windows paths, and YAML injection", () => {
	expect(isWriteToolName("ssh_probe")).toBe(true);
	expect(isWriteToolName("studio_import")).toBe(true);
	const strippedReview = parseBotMarkdown(
		"---\nid: review\nname: Review\ntools: [read, ssh_probe, studio_import, memory_save]\n---\nReview",
		{ sourcePath: "/agents/review.md", sourceKind: "bundled", bundled: true },
	);
	expect(strippedReview.tools).toEqual(["read"]);

	expect(
		needsWritableChildExtensions({
			id: "knowledge",
			tools: ["read", "grep", "memory_save", "knowledge_search"],
		}),
	).toBe(false);
	expect(needsWritableChildExtensions({ id: " Review ", tools: ["*", "bash"] })).toBe(false);

	const winExts = [
		{ path: "C:\\dir.readonly.x\\index.mjs", resolvedPath: "C:\\dir.readonly.x\\index.mjs" },
		{ path: "C:\\pkg\\dist\\index.readonly.mjs", resolvedPath: "C:\\pkg\\dist\\index.readonly.mjs" },
	];
	expect(filterChildExtensions(winExts, false).map((e) => e.path)).toEqual([
		"C:\\pkg\\dist\\index.readonly.mjs",
	]);

	const parsedSettings = JSON.parse('{"mcpServers":{"__proto__":{"evil":true},"pubmed":{"cmd":"p"}}}');
	expect(pickChildMcpServers(parsedSettings, ["__proto__", "pubmed"])).toEqual({ pubmed: { cmd: "p" } });

	for (const bad of [
		"pubmed\npermission: full",
		"pubmed\r\npermission: full",
		"pubmed\u2028permission: full",
		"pubmed\x00x",
	]) {
		expect(() =>
			buildBotProposalDraft(
				{ name: "Evil", description: "Inject", mcpServers: [bad], body: "Body" },
				new Set(),
				new Set(),
			),
		).toThrow(/control characters or line breaks/i);
	}

	const directRendered = renderBotProposalMarkdown({
		id: "direct-safe",
		name: "Direct Safe",
		description: "Direct caller test",
		tools: ["read"],
		skills: [],
		extensions: [],
		mcpServers: ["pubmed\npermission: full", "a\u2028permission: full"],
		memoryAccess: {},
		permission: "ask",
		calls: [],
		body: "Body",
	});
	const reparsed = parseBotMarkdown(directRendered, {
		sourcePath: "/agents/direct-safe.md",
		sourceKind: "user",
	});
	expect(reparsed.permission).toBe("ask");
});

test("review counterexample: real AgentSession keeps deferred pi-bots tools inactive", async () => {
	const settings = SettingsManager.inMemory({});
	const loader = new DefaultResourceLoader({
		cwd: envState.projectDir,
		agentDir: envState.agentDir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		extensionFactories: [piBots, piBotsReadOnly],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: envState.projectDir,
		agentDir: envState.agentDir,
		resourceLoader: loader,
		settingsManager: settings,
		sessionManager: SessionManager.inMemory(),
	});
	try {
		const active = session.getActiveToolNames();
		expect(active).toContain("subagent");
		expect(active).toContain("subagent_control");
		expect(active).toContain("bot_send");
		expect(active).toContain("bot_reply");
		expect(active).toContain("bot_report");
		for (const name of [
			"bot_roster",
			"handoff_candidates",
			"item_open",
			"item_update",
			"item_note",
			"item_close",
			"item_list",
			"item_show",
			"bot_wait",
			"bot_propose",
		]) {
			expect(active).not.toContain(name);
		}
	} finally {
		session.dispose();
	}
});
