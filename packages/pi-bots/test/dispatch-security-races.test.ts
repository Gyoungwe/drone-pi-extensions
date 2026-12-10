import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import { dispatchChildBot } from "../src/runtime/child-runner.js";
import { spawnChildSession } from "../src/runtime/child-session.js";
import {
	findLiveDispatch,
	resetDispatchesForTests,
	stopDispatch,
	waitForDispatch,
} from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { listHandoffs } from "../src/store/handoffs.js";
import { makeBotReportDoneTool } from "../src/tools/bot-receipt-tools.js";
import type { BotDefinition } from "../src/types.js";
import { createFakeHost } from "./fake-host.js";

const testState = { activeDirectory: "", previousAgentDirectory: undefined as string | undefined };

beforeEach(() => {
	resetDispatchesForTests();
	resetRuntimeStateForTests();
	testState.activeDirectory = mkdtempSync(join(tmpdir(), "pi-bots-dispatch-security-"));
	testState.previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = testState.activeDirectory;
});

afterEach(() => {
	resetDispatchesForTests();
	if (testState.previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = testState.previousAgentDirectory;
	rmSync(testState.activeDirectory, { recursive: true, force: true });
});

function bot(): BotDefinition {
	return {
		id: "scout",
		idDerived: false,
		name: "Scout",
		description: "Research helper",
		tools: ["read"],
		skills: [],
		extensions: [],
		mcpServers: [],
		memoryAccess: {},
		permission: "ask",
		calls: [],
		schedule: [],
		enabled: true,
		prompt: "Scout instructions",
		sourceKind: "bundled",
		sourcePath: "/bots/scout.md",
		sha256: "abc",
		bundled: true,
		bundledVerified: true,
	};
}

function runContext(sessionId = "existing-session") {
	return {
		runId: "run-path",
		dispatchId: "dispatch-path",
		rootRunId: "root-path",
		sessionId,
		parentSessionId: "parent-path",
		botId: "scout",
		bot: bot(),
		callChain: ["main", "scout"],
		depth: 1,
		round: 1,
		effectivePermission: "ask" as const,
		parentHasUser: false,
		cwd: testState.activeDirectory,
		budget: {
			maxDepth: 2,
			maxTotalRuns: 10,
			maxParallelPerParent: 4,
			maxPairRounds: 4,
			maxTokens: 100_000,
		},
	};
}

it("rejects resume paths outside the fallback directory before host dispatch", async () => {
	const host = createFakeHost({ cwd: testState.activeDirectory });
	const outsidePath = join(testState.activeDirectory, "private-session.jsonl");
	writeFileSync(outsidePath, "private");
	let spawnRequests = 0;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, () => {
		spawnRequests += 1;
	});

	await expect(
		spawnChildSession({
			pi: host.pi,
			ctx: host.ctx,
			runCtx: runContext(),
			promptSegments: [],
			agentDir: testState.activeDirectory,
			resumeSessionFile: outsidePath,
		}),
	).rejects.toThrow(/inside the isolated bot child session directory/i);
	expect(spawnRequests).toBe(0);
});

it("rejects symlinked resume files that resolve outside the fallback directory", async () => {
	const host = createFakeHost({ cwd: testState.activeDirectory });
	const sessionDir = join(testState.activeDirectory, "pi-bots", "child-sessions");
	const outsidePath = join(testState.activeDirectory, "private-session.jsonl");
	const linkPath = join(sessionDir, "link.jsonl");
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(outsidePath, "private");
	symlinkSync(outsidePath, linkPath);
	let spawnRequests = 0;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, () => {
		spawnRequests += 1;
	});

	await expect(
		spawnChildSession({
			pi: host.pi,
			ctx: host.ctx,
			runCtx: runContext(),
			promptSegments: [],
			agentDir: testState.activeDirectory,
			resumeSessionFile: linkPath,
		}),
	).rejects.toThrow(/inside the isolated bot child session directory/i);
	expect(spawnRequests).toBe(0);
});

function waitForTwoSignatures(host: ReturnType<typeof createFakeHost>): void {
	let signCount = 0;
	let releaseSigning = () => undefined;
	const signingGate = new Promise<void>((resolve) => {
		releaseSigning = resolve;
	});
	host.pi.events.on(BOT_EVENTS.handoffSign, (raw) => {
		const request = raw as { reply: (value: unknown) => void };
		signCount += 1;
		request.reply(signingGate.then(() => ({ signature: "signed", keyId: "test-key" })));
		if (signCount === 2) releaseSigning();
	});
}

function installReportingChild(host: ReturnType<typeof createFakeHost>, onReportStart: () => void): void {
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const request = raw as { reply: (value: unknown) => void };
		request.reply({
			session: {
				sessionId: "child-race",
				prompt: async () => {
					const childContext = {
						...host.ctx,
						sessionManager: { getSessionId: () => "child-race" },
					};
					const reportTool = makeBotReportDoneTool(host.pi);
					const report = reportTool.execute(
						"receipt",
						{ outcome: "succeeded", verdict: "pass", summary: "Finished" },
						new AbortController().signal,
						undefined,
						childContext,
					);
					onReportStart();
					await report;
				},
				abort: async () => undefined,
			},
		});
	});
}

it("settles one receipt when stop races with a child report", async () => {
	const host = createFakeHost({ cwd: testState.activeDirectory, sessionId: "parent-race" });
	let reportStarted = () => undefined;
	const started = new Promise<void>((resolve) => {
		reportStarted = resolve;
	});
	waitForTwoSignatures(host);
	installReportingChild(host, reportStarted);
	const outcome = await dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: bot(),
		task: "report completion",
		brief: {
			goal: "Report completion",
			scope: "Child run",
			acceptance: "One receipt settles the run",
			verify: "Read the receipt",
			report: "Structured receipt",
		},
		waitMode: "async",
	});
	const live = findLiveDispatch({ runId: outcome.runId });
	if (!live) throw new Error("Expected the child to remain live during the report race.");
	await started;
	await stopDispatch(live);
	const settled = await waitForDispatch({ runId: outcome.runId }, 1000);
	const receipts = listHandoffs({ runId: outcome.runId }, testState.activeDirectory);

	expect(receipts).toHaveLength(1);
	expect(settled?.handoffId).toBe(receipts[0]?.id);
	expect(settled?.outcome).toBe(receipts[0]?.outcome);
	expect(["cancelled", "succeeded"]).toContain(settled?.outcome);
});

it("releases child resources when launch cleanup cannot write a system receipt", async () => {
	const host = createFakeHost({ cwd: testState.activeDirectory, sessionId: "parent-cleanup" });
	const controller = new AbortController();
	let disposed = 0;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const request = raw as { reply: (value: unknown) => void };
		request.reply({
			session: {
				sessionId: "child-cleanup",
				prompt: async () => undefined,
				abort: async () => undefined,
				dispose: () => {
					disposed += 1;
				},
			},
		});
		controller.abort();
	});
	host.pi.events.on(BOT_EVENTS.handoffSign, () => {
		throw new Error("signing unavailable");
	});

	await expect(
		dispatchChildBot({
			pi: host.pi,
			ctx: host.ctx,
			targetBot: bot(),
			task: "abort during spawn",
			brief: {
				goal: "Exercise cleanup",
				scope: "Spawn",
				acceptance: "Release resources",
				verify: "Check active state",
				report: "Receipt failure",
			},
			waitMode: "async",
			signal: controller.signal,
		}),
	).rejects.toThrow();

	expect(findLiveDispatch({ sessionId: "child-cleanup" })).toBeUndefined();
	expect(getRuntimeState().localSlots.size).toBe(0);
	expect(disposed).toBe(1);
});
