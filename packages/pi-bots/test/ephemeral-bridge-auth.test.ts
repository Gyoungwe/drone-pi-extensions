import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import piBots from "../src/index.js";
import { childLoader, ephemeralEntries } from "../src/runtime/child-loader.js";
import { bindNativeChildExtensions, registerChildContext } from "../src/runtime/child-session.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import type { RunContext } from "../src/types.js";
import { createFakeHost, type FakeHost, must } from "./fake-host.js";

const CARD = {
	cardId: "card",
	studyId: "study",
	domain: "scrna",
	parameters: [
		{
			name: "resolution",
			paperValue: 0.8,
			selectedValue: 0.8,
			diffReasonCode: "match",
			excerpt: { sourcePath: "papers/a.pdf", page: 1 },
		},
	],
};

afterEach(() => {
	resetRuntimeStateForTests();
	vi.unstubAllEnvs();
});

async function setupParent(cwd: string, egress: boolean): Promise<FakeHost> {
	const host = createFakeHost({ cwd, sessionId: "parent" });
	piBots(host.pi);
	host.pi.getSettings = () => ({
		packages: [resolve("."), ...(egress ? [{ source: resolve("../pi-research") }] : [])],
	});
	const parentPlan = must(host.tools.get("research_plan"), "parent research_plan");
	const parentRun = (params: Record<string, unknown>) =>
		parentPlan.execute("c", { planId: "p", ...params }, undefined, undefined, host.ctx);
	await parentRun({
		action: "create",
		title: "P",
		tickets: [{ ticketId: "t", kind: "param_card", title: "T" }],
	});
	await parentRun({ action: "claim", ticketId: "t", claimerId: "bee", attemptId: "a" });
	return host;
}

async function spawnBee(host: FakeHost, cwd: string, exec: boolean, egress: boolean) {
	const { bot } = buildEphemeralBotDefinition({
		ephemeralRole: { id: "bee", name: "Bee", brief: "Check", capabilities: { exec, egress } },
		ctx: host.ctx,
	});
	const runCtx: RunContext = {
		runId: "bee",
		dispatchId: "bee",
		rootRunId: "root",
		sessionId: "child-bee",
		parentSessionId: "parent",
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
	registerChildContext(host.pi, host.ctx, bot, runCtx);
	bot.extensions = ephemeralEntries(host.pi, runCtx, cwd);
	const { loader, childSettings } = await childLoader(host.pi, runCtx, cwd);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		tools: bot.tools,
		resourceLoader: loader,
		settingsManager: childSettings,
		sessionManager: SessionManager.inMemory(cwd),
	});
	await bindNativeChildExtensions(session, runCtx);
	return session;
}

// Red-team: the bridged research_plan is the parent's tool object, so authority must come from
// the child session's own ctx, never from the coordinator that created the tool.
it.each([
	[false, false],
	[true, true],
])("bridged research_plan authorizes as the ephemeral child (exec=%s, egress=%s)", async (exec, egress) => {
	const cwd = mkdtempSync(join(tmpdir(), "bee-auth-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	const session = await spawnBee(await setupParent(cwd, egress), cwd, exec, egress);
	try {
		expect(session.getActiveToolNames()).not.toContain("subagent");
		const tool = must(session.getToolDefinition("research_plan"), "child research_plan");
		const ctx = must(session.extensionRunner, "runner").createContext();
		const run = (params: Record<string, unknown>) =>
			tool.execute("x", { planId: "p", ...params }, undefined, undefined, ctx);
		for (const action of ["create", "spawn_member", "recover", "shift_handover"]) {
			await expect(run({ action, ticketId: "t" })).rejects.toThrow(/Blocked/);
		}
		// A writable ephemeral may park its own card but must never self-approve the freeze.
		if (exec) await run({ action: "submit_param_card", ticketId: "t", card: CARD });
		await expect(run({ action: "confirm_freeze", ticketId: "t", approvedBy: "human" })).rejects.toThrow(
			/Blocked/,
		);
		if (!exec) await expect(run({ action: "resolve_blocker", ticketId: "t" })).rejects.toThrow(/Blocked/);
		await expect(run({ action: "post_board", text: "hi", authorId: "coordinator" })).rejects.toThrow(/spoof/);
		const posted = JSON.stringify((await run({ action: "post_board", text: "hi" })).details);
		expect(posted).toContain('"authorId":"bee"');
		expect(posted).not.toContain('"authorId":"coordinator"');
	} finally {
		session.dispose();
		rmSync(cwd, { recursive: true, force: true });
	}
});
