import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import piBotsReadOnly from "../src/index.readonly.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { listArmedWaits, parseBotMarkdown, readHandoff } from "../src/store.js";
import type { HandoffStepsSummary, WaitRecord } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";

const TEST_ROOT = "/tmp/T781/steps-report";

describe("T769g handoff_report.steps and handoff.completed wait integration", () => {
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevHome = process.env.HOME;
	let tempDir = "";
	let agentDir = "";
	let cwd = "";

	beforeEach(() => {
		resetRuntimeStateForTests();
		tempDir = join(TEST_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
		const homeDir = join(tempDir, "home");
		agentDir = join(tempDir, "agent");
		cwd = join(tempDir, "project");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		process.env.HOME = homeDir;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	function setupSharedHostAndChild() {
		const mainHost = createFakeHost({ cwd, sessionId: "sess-main-steps" });
		piBots(mainHost.pi);

		const childHost = createFakeHost({
			cwd,
			sessionId: "sess-child-steps",
			events: mainHost.pi.events,
		});
		getRuntimeState().runContexts.set("sess-child-steps", {
			runId: "run-steps-1",
			rootRunId: "run-steps-1",
			sessionId: "sess-child-steps",
			parentSessionId: "sess-main-steps",
			botId: "analysis",
			bot: parseBotMarkdown("---\nname: Analysis\nid: analysis\n---\nAnalyze data.\n", {
				sourcePath: join(agentDir, "agents", "analysis.md"),
				sourceKind: "bundled",
			}),
			callChain: ["main", "analysis"],
			depth: 1,
			round: 1,
			effectivePermission: "ask",
			parentHasUser: true,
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
		return { mainHost, childHost };
	}

	it("validates steps, detects missing/blocked steps, deduplicates/sorts, and chains handoff.completed to armed waits", async () => {
		const { mainHost, childHost } = setupSharedHostAndChild();
		await mainHost.emitHook("session_start", {});
		await childHost.emitHook("session_start", {});

		const artifactFile = join(cwd, "de.tsv");
		writeFileSync(artifactFile, "gene\tlog2fc\nTP53\t2.1\n");

		// Arm a wait for handoff.completed from analysis with itemId item-42
		const triggered: Array<{ wait: WaitRecord; payload: Record<string, unknown> }> = [];
		mainHost.pi.events.on(BOT_EVENTS.waitTriggered, (ev) => {
			triggered.push(ev as { wait: WaitRecord; payload: Record<string, unknown> });
		});
		const waitTool = must(mainHost.tools.get("bot_wait"), "bot_wait");
		await waitTool.execute(
			"w-chain",
			{
				action: "create",
				botId: "review",
				itemId: "item-42",
				eventTopic: "handoff.completed",
				matchFilter: { toBotId: "analysis", verdict: "issue", itemId: "item-42" },
				prompt: "Inspect incomplete steps from analysis handoff",
			},
			undefined,
			undefined,
			mainHost.ctx,
		);
		expect(listArmedWaits(agentDir)).toHaveLength(1);

		const handoffReport = must(childHost.tools.get("handoff_report"), "handoff_report");

		// Invalid step number rejected
		await expect(
			handoffReport.execute(
				"ho-bad-1",
				{
					verdict: "pass",
					summary: "Bad step number",
					evidence: [{ path: artifactFile }],
					steps: [{ n: 0, status: "done" }],
				},
				undefined,
				undefined,
				childHost.ctx,
			),
		).rejects.toThrow(/positive integer/u);

		// Invalid step status rejected
		await expect(
			handoffReport.execute(
				"ho-bad-2",
				{
					verdict: "pass",
					summary: "Bad step status",
					evidence: [{ path: artifactFile }],
					steps: [{ n: 1, status: "unknown" }],
				},
				undefined,
				undefined,
				childHost.ctx,
			),
		).rejects.toThrow(/done.*skipped.*blocked/u);

		// Out-of-order + duplicate step + missing step 2 + blocked step 4 => incomplete=true + triggers wait
		const reportRes = await handoffReport.execute(
			"ho-ok-1",
			{
				verdict: "issue",
				summary: "Completed steps 1, 3; step 4 blocked; step 2 missed",
				evidence: [{ path: artifactFile, lineStart: 1, lineEnd: 2 }],
				itemId: "item-42",
				expectedSteps: 4,
				steps: [
					{ n: 3, status: "skipped", note: "QC already clean" },
					{ n: 1, status: "blocked", note: "initial" },
					{ n: 1, status: "done", note: "retry succeeded" },
					{ n: 4, status: "blocked", note: "missing control sample" },
				],
			},
			undefined,
			undefined,
			childHost.ctx,
		);
		const details = reportRes.details as { handoffId: string; stepsSummary: HandoffStepsSummary };
		expect(details.stepsSummary.reported).toBe(3);
		expect(details.stepsSummary.done).toBe(1);
		expect(details.stepsSummary.skipped).toBe(1);
		expect(details.stepsSummary.blocked).toBe(1);
		expect(details.stepsSummary.expected).toBe(4);
		expect(details.stepsSummary.missingSteps).toEqual([2]);
		expect(details.stepsSummary.incomplete).toBe(true);
		expect(details.stepsSummary.incompleteReason).toContain("missing step(s): 2");
		expect(details.stepsSummary.incompleteReason).toContain("blocked step(s): 4");

		const stored = must(readHandoff(details.handoffId, agentDir), "stored handoff");
		expect(stored.steps?.map((s) => s.n)).toEqual([1, 3, 4]);
		expect(stored.steps?.[0].status).toBe("done");
		expect(stored.stepsSummary?.incomplete).toBe(true);
		expect(stored.itemId).toBe("item-42");

		// Verify handoff.completed fired the armed wait exactly once
		expect(triggered).toHaveLength(1);
		expect(triggered[0].payload.handoffId).toBe(details.handoffId);
		expect(triggered[0].payload.itemId).toBe("item-42");
		expect(listArmedWaits(agentDir)).toHaveLength(0);
	});
});
