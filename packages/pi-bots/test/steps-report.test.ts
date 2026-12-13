import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import piBotsReadOnly from "../src/index.readonly.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import {
	listArmedWaits,
	parseBotMarkdown,
	readHandoff,
	readItem,
	readWait,
	verifyHandoffFiles,
} from "../src/store.js";
import { botReportDoneParameters, handoffReportParameters } from "../src/tools/handoff-schema.js";
import type { HandoffStepsSummary, WaitRecord } from "../src/types.js";
import { createFakeHost, must } from "./fake-host.js";

const TEST_ROOT = "/tmp/T781/steps-report";
it("distinguishes a completed negative review from an execution failure", () => {
	for (const schema of [handoffReportParameters, botReportDoneParameters]) {
		expect(schema.properties.outcome.description).toContain("succeeded + issue");
	}
});
const envState = {
	prevAgentDir: process.env.PI_CODING_AGENT_DIR,
	prevHome: process.env.HOME,
	tempDir: "",
	agentDir: "",
	cwd: "",
};

function setupSharedHostAndChild() {
	const mainHost = createFakeHost({ cwd: envState.cwd, sessionId: "sess-main-steps" });
	piBots(mainHost.pi);

	const childHost = createFakeHost({
		cwd: envState.cwd,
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
			sourcePath: join(envState.agentDir, "agents", "analysis.md"),
			sourceKind: "bundled",
		}),
		callChain: ["main", "analysis"],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: true,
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
	return { mainHost, childHost };
}

beforeEach(() => {
	resetRuntimeStateForTests();
	envState.tempDir = join(TEST_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
	const homeDir = join(envState.tempDir, "home");
	envState.agentDir = join(envState.tempDir, "agent");
	envState.cwd = join(envState.tempDir, "project");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(envState.agentDir, { recursive: true });
	mkdirSync(envState.cwd, { recursive: true });
	process.env.HOME = homeDir;
	process.env.PI_CODING_AGENT_DIR = envState.agentDir;
});

afterEach(() => {
	if (envState.prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prevAgentDir;
	if (envState.prevHome === undefined) delete process.env.HOME;
	else process.env.HOME = envState.prevHome;
	if (envState.tempDir) rmSync(envState.tempDir, { recursive: true, force: true });
});

describe("T769g handoff_report.steps validation", () => {
	it("rejects invalid step numbers and statuses", async () => {
		const { mainHost, childHost } = setupSharedHostAndChild();
		await mainHost.emitHook("session_start", {});
		await childHost.emitHook("session_start", {});
		const artifactFile = join(envState.cwd, "de.tsv");
		writeFileSync(artifactFile, "gene\tlog2fc\nTP53\t2.1\n");
		const handoffReport = must(childHost.tools.get("bot_report"), "bot_report");

		await expect(
			handoffReport.execute(
				"ho-bad-1",
				{
					outcome: "succeeded",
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

		await expect(
			handoffReport.execute(
				"ho-bad-2",
				{
					outcome: "succeeded",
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
	});
});

describe("T769g handoff_report.steps and handoff.completed wait integration", () => {
	it("detects missing/blocked steps, deduplicates/sorts, and chains handoff.completed to armed waits", async () => {
		const { mainHost, childHost } = setupSharedHostAndChild();
		await mainHost.emitHook("session_start", {});
		await childHost.emitHook("session_start", {});

		const artifactFile = join(envState.cwd, "de.tsv");
		writeFileSync(artifactFile, "gene\tlog2fc\nTP53\t2.1\n");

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
		expect(listArmedWaits(envState.agentDir)).toHaveLength(1);

		const handoffReport = must(childHost.tools.get("bot_report"), "bot_report");
		const reportRes = await handoffReport.execute(
			"ho-ok-1",
			{
				outcome: "succeeded",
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
		expect(details.stepsSummary).toMatchObject({
			reported: 3,
			done: 1,
			skipped: 1,
			blocked: 1,
			expected: 4,
			missingSteps: [2],
			incomplete: true,
		});
		expect(details.stepsSummary.incompleteReason).toContain("missing step(s): 2");
		expect(details.stepsSummary.incompleteReason).toContain("blocked step(s): 4");

		const stored = must(readHandoff(details.handoffId, envState.agentDir), "stored handoff");
		expect(stored.steps?.map((s) => s.n)).toEqual([1, 3, 4]);
		expect(stored.steps?.[0].status).toBe("done");
		expect(stored.stepsSummary?.incomplete).toBe(true);
		expect(stored.itemId).toBe("item-42");

		expect(triggered).toHaveLength(1);
		expect(triggered[0].payload.handoffId).toBe(details.handoffId);
		expect(triggered[0].payload.itemId).toBe("item-42");
		expect(listArmedWaits(envState.agentDir)).toHaveLength(0);
	});
});

describe("B3/B4 hardening regressions", () => {
	it("blocks YAML newline injection in bot_propose, empty reviewedFiles pass, and prototype id lookups", async () => {
		const host = createFakeHost({ cwd: envState.cwd, hasUI: true });
		piBots(host.pi);
		await host.emitHook("session_start", {});
		const propose = must(host.tools.get("bot_propose"), "bot_propose");

		await expect(
			propose.execute(
				"inj-1",
				{
					id: "inj-bot",
					name: "Injector",
					description: "desc",
					tools: ["read\npermission: full"],
					body: "body",
				},
				undefined,
				undefined,
				host.ctx,
			),
		).rejects.toThrow(/control characters|line breaks/i);

		expect(readItem("toString", envState.agentDir)).toBeUndefined();
		expect(readWait("constructor", envState.agentDir)).toBeUndefined();
		expect(
			verifyHandoffFiles({
				v: 1,
				id: "ho-empty",
				runId: "r-1",
				rootRunId: "r-1",
				botId: "review",
				isReview: true,
				bundledReview: false,
				verdict: "pass",
				summary: "none",
				evidence: [{ path: "x" }],
				findings: [],
				droppedWithoutEvidence: 0,
				candidates: [],
				reviewedFiles: [],
				signed: false,
				createdAt: new Date().toISOString(),
			}).filesUnchanged,
		).toBe(false);
	});
});

it("blocks Unicode line separators and quotes commas in bot_propose flow arrays", async () => {
	const host = createFakeHost({ cwd: envState.cwd, hasUI: true });
	piBots(host.pi);
	await host.emitHook("session_start", {});
	const propose = must(host.tools.get("bot_propose"), "bot_propose");

	await expect(
		propose.execute(
			"inj-2",
			{
				id: "inj-bot-2",
				name: "Injector",
				description: "desc\u2028permission: full",
				tools: ["read"],
				body: "body",
			},
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/control characters|line breaks/i);

	const commaProposal = await propose.execute(
		"comma-1",
		{
			id: "comma-bot",
			name: "CommaBot",
			description: "desc",
			tools: ["read, bash"],
			body: "body",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect((commaProposal.details as { markdown: string }).markdown).toContain('tools: ["read, bash"]');
});
