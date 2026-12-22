import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { registerChildContext, spawnChildSession } from "../src/runtime/child-session.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import type { RunContext } from "../src/types.js";
import { must } from "./fake-host.js";

afterEach(() => {
	resetRuntimeStateForTests();
	vi.unstubAllEnvs();
});

// Drone loads built-in packages (pi-research) by path, so `settings.packages` never lists them.
it("resolves ephemeral entries from packages the host loaded by path", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "bee-host-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	const captured: { pi?: ExtensionAPI } = {};
	const settingsManager = SettingsManager.inMemory({});
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		additionalExtensionPaths: [resolve("dist/index.mjs"), resolve("../pi-research/dist/index.mjs")],
		extensionFactories: [
			(pi: ExtensionAPI) => {
				captured.pi = pi;
			},
		],
	});
	await loader.reload();
	const parent = await createAgentSession({
		cwd,
		agentDir: cwd,
		resourceLoader: loader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
	});
	await parent.session.bindExtensions({});
	const pi = must(captured.pi, "parent pi");
	const ctx = must(parent.session.extensionRunner, "runner").createContext();
	// Each extension gets its own API object; pi-bots keys its plan tool by its own, which the factory cannot see.
	const planTool = must(parent.session.getToolDefinition("research_plan"), "parent research_plan");
	getRuntimeState().planTools.set(pi, planTool);
	const { bot } = buildEphemeralBotDefinition({
		ephemeralRole: {
			id: "scout",
			name: "Scout",
			brief: "Search",
			capabilities: { exec: false, egress: true },
		},
		ctx,
	});
	const runCtx: RunContext = {
		runId: "scout",
		dispatchId: "scout",
		rootRunId: "root",
		sessionId: "child-scout",
		parentSessionId: ctx.sessionManager.getSessionId(),
		botId: bot.id,
		bot,
		callChain: ["main", bot.id],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: true,
		cwd,
		budget: { maxDepth: 3, maxTotalRuns: 12, maxParallelPerParent: 3, maxPairRounds: 2, maxTokens: 100000 },
	};
	try {
		registerChildContext(pi, ctx, bot, runCtx);
		const child = await spawnChildSession({ pi, ctx, agentDir: cwd, promptSegments: [], runCtx });
		try {
			expect(child.getActiveToolNames?.().sort()).toEqual(
				["read", "grep", "find", "ls", "research_plan", "bot_report", "web_search", "fetch_content"].sort(),
			);
		} finally {
			await child.dispose?.();
		}
	} finally {
		parent.session.dispose();
		rmSync(cwd, { recursive: true, force: true });
	}
});
