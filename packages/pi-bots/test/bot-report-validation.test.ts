import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import piBots from "../src/index.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readHandoff } from "../src/store/handoffs.js";
import { botReportParameters } from "../src/tools/bot-comm-schema.js";
import { createFakeHost } from "./fake-host.js";

const envState: { tempDir: string; prevAgentDir: string | undefined } = {
	tempDir: "",
	prevAgentDir: undefined,
};

beforeEach(() => {
	envState.tempDir = mkdtempSync(join(tmpdir(), "pi-bots-p03-"));
	envState.prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = envState.tempDir;
	resetRuntimeStateForTests();
	resetDispatchesForTests();
});

afterEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	if (envState.prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prevAgentDir;
	rmSync(envState.tempDir, { recursive: true, force: true });
});

it("exposes strict schemas and rejects malformed Astra-style bot_report fields with indexed errors", async () => {
	expect(Object.keys(botReportParameters.properties.checksRun.items.properties)).toEqual(
		expect.arrayContaining(["name", "status", "summary"]),
	);
	expect(Object.keys(botReportParameters.properties.findings.items.properties)).toEqual(
		expect.arrayContaining(["message", "severity", "evidence"]),
	);
	expect(Object.keys(botReportParameters.properties.evidence.items.properties)).toEqual(
		expect.arrayContaining(["path", "lineStart", "lineEnd", "quote", "note"]),
	);

	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "child-review-p03" });
	piBots(host.pi);
	getRuntimeState().sessionIdentities.set("child-review-p03", { botId: "review", isChild: true });
	const reportTool = host.tools.get("bot_report");

	await expect(
		reportTool?.execute(
			"c-malformed",
			{
				outcome: "succeeded",
				verdict: "pass",
				summary: "Review complete",
				checksRun: [
					{ check: "sample_count", result: "pass", details: "ok" },
					{ check: "missing_rate", result: "pass", details: "ok" },
					{ check: "lofo_cv", result: "pass", details: "ok" },
					{ check: "figure_hashes", result: "pass", details: "ok" },
				],
				findings: [
					{ severity: "info", category: "qc", summary: "BindingDB missing", evidence: "results/qc.tsv:12" },
					{ severity: "warning", category: "stats", summary: "Small N", evidence: "results/stats.tsv:4" },
					{ severity: "info", category: "code", summary: "Deterministic seed", evidence: "run.py:8" },
				],
			},
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/invalidItems=10[\s\S]*checksRun\[0\][\s\S]*findings\[0\][\s\S]*findings\[0\]\.evidence/);
});

it("persists canonical 4+3 bot_report fields cleanly and allows legitimate empty findings", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "child-review-p03-valid" });
	piBots(host.pi);
	getRuntimeState().sessionIdentities.set("child-review-p03-valid", { botId: "review", isChild: true });
	const reportTool = host.tools.get("bot_report");

	const validRes = (await reportTool?.execute(
		"c-valid-4-3",
		{
			outcome: "succeeded",
			verdict: "pass",
			summary: "All 4 checks and 3 findings verified",
			checksRun: [
				{ name: "sample_count", status: "passed", summary: "n=1248" },
				{ name: "missing_rate", status: "passed", summary: "0% missing" },
				{ name: "lofo_cv", status: "passed", summary: "AUC=0.91" },
				{ name: "figure_hashes", status: "passed", summary: "5/5 matched" },
			],
			findings: [
				{
					message: "BindingDB missing",
					severity: "info",
					evidence: [{ path: "results/qc.tsv", lineStart: 12 }],
				},
				{
					message: "Small N in subgroup",
					severity: "warning",
					evidence: [{ path: "results/stats.tsv", lineStart: 4 }],
				},
				{
					message: "Deterministic seed verified",
					severity: "info",
					evidence: [{ path: "run.py", lineStart: 8 }],
				},
			],
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { handoffId: string; invalidItems: number; droppedWithoutEvidence: number } };
	expect(validRes.details.invalidItems).toBe(0);
	expect(validRes.details.droppedWithoutEvidence).toBe(0);
	const saved = readHandoff(validRes.details.handoffId, envState.tempDir);
	expect(saved?.checksRun).toHaveLength(4);
	expect(saved?.findings).toHaveLength(3);
	expect(saved?.findings[1]?.severity).toBe("warning");

	const emptyFindingsRes = (await reportTool?.execute(
		"c-empty-findings",
		{
			outcome: "succeeded",
			verdict: "pass",
			summary: "Clean review with no issues",
			checksRun: [{ name: "smoke", status: "passed" }],
			findings: [],
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { handoffId: string; invalidItems: number; droppedWithoutEvidence: number } };
	expect(emptyFindingsRes.details.invalidItems).toBe(0);
	expect(emptyFindingsRes.details.droppedWithoutEvidence).toBe(0);
	expect(readHandoff(emptyFindingsRes.details.handoffId, envState.tempDir)?.findings).toEqual([]);
});
