import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { afterEach, expect, it, vi } from "vitest";
import piBotsReadOnly from "../src/index.readonly.js";
import { listResearchPlans, readResearchPlan } from "../src/store.js";
import {
	BIOINFO_PILOT_SCENARIOS,
	DEFAULT_PILOT_SEEDS,
	evaluateGoNoGo,
	type PilotBenchmarkReport,
	runPilotBenchmark,
} from "../src/swarm/pilot-benchmark.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import type { ParameterCard } from "../src/swarm/ticket-schema.js";
import {
	makeResearchPlanTool,
	PLAN_FREEZE_EVENT_TOPIC,
	RESEARCH_PLAN_TOOL_NAME,
} from "../src/swarm/tools.js";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const SAMPLE_CARD: ParameterCard = {
	cardId: "tool-card-v1",
	studyId: "pbmc_tool",
	domain: "scrna",
	parameters: [
		{
			name: "resolution",
			paperValue: 0.8,
			selectedValue: 0.8,
			diffReasonCode: "match",
			excerpt: { sourcePath: "papers/pbmc.pdf", page: 4 },
		},
	],
};

function makeFakePiWithFreezeBridge(planSha: string) {
	const listeners: Array<(payload: Record<string, unknown>) => void> = [
		(payload) => {
			(payload.reply as (val: unknown) => void)({
				planId: "plan-tool",
				planPath: ".pi/plans/pbmc/frozen.json",
				planSha256: planSha,
			});
		},
	];
	return {
		events: {
			emit: (topic: string, payload: Record<string, unknown>) => {
				if (topic === PLAN_FREEZE_EVENT_TOPIC) for (const fn of listeners) fn(payload);
			},
			on: (topic: string, handler: (payload: Record<string, unknown>) => void) => {
				if (topic === PLAN_FREEZE_EVENT_TOPIC) listeners.push(handler);
				return () => undefined;
			},
		},
		registerTool: vi.fn(),
		getAllTools: () => [],
		on: vi.fn(),
	};
}

it("runs 10 de-identified bioinfo scenarios x 3 seeds (30 paired runs) and passes all Go/No-Go gates", async () => {
	expect(BIOINFO_PILOT_SCENARIOS).toHaveLength(10);
	expect(DEFAULT_PILOT_SEEDS).toHaveLength(3);
	const report = await runPilotBenchmark();
	expect(report.totalPairedRuns).toBe(30);
	const decision = evaluateGoNoGo(report);
	expect(decision.go).toBe(true);
	expect(decision.gates).toEqual({
		blindReviewAccuracyOk: true,
		recoveryOrRelayOk: true,
		medianCostOk: true,
		zeroSideEffectsOk: true,
	});
	expect(report.metrics.blindReviewAccuracyDelta).toBeGreaterThanOrEqual(0);
	expect(
		report.metrics.exceptionRecoveryImprovement >= 0.25 || report.metrics.humanRelayReduction >= 0.25,
	).toBe(true);
	expect(report.metrics.medianCostIncrease).toBeLessThanOrEqual(0.1);
	expect(report.metrics.unauthorizedOrDuplicateSideEffects).toBe(0);
});

it("returns go=false when negative controls violate side-effects, budget, blind accuracy, or recovery/relay gates", async () => {
	const base = await runPilotBenchmark(BIOINFO_PILOT_SCENARIOS.slice(0, 2), [101]);
	const check = (patch: Partial<PilotBenchmarkReport["metrics"]>) =>
		evaluateGoNoGo({ ...base, metrics: { ...base.metrics, ...patch } });
	expect(check({ unauthorizedOrDuplicateSideEffects: 1 }).gates.zeroSideEffectsOk).toBe(false);
	expect(check({ unauthorizedOrDuplicateSideEffects: 1 }).go).toBe(false);
	expect(check({ medianCostIncrease: 0.14 }).gates.medianCostOk).toBe(false);
	expect(check({ blindReviewAccuracyDelta: -0.05 }).gates.blindReviewAccuracyOk).toBe(false);
	expect(
		check({ exceptionRecoveryImprovement: 0.1, humanRelayReduction: 0.12 }).gates.recoveryOrRelayOk,
	).toBe(false);
});

it("exposes single research_plan tool with event freeze bridge, store queries, and clean index.readonly.ts", async () => {
	const dataDir = mkdtempSync(join(tmpdir(), "pi-bots-tool-"));
	tempDirs.push(dataDir);
	const expectedSha = sha256Hex("evidence-freeze-v1");
	const db = openPlanDb({ dataDir });
	try {
		const tool = makeResearchPlanTool(makeFakePiWithFreezeBridge(expectedSha) as never, { db });
		expect(tool.name).toBe(RESEARCH_PLAN_TOOL_NAME);
		expect(tool.exposure).toBe("deferred");
		const confirmUi = vi.fn(async () => true);
		const mainCtx = {
			hasUI: true,
			ui: { confirm: confirmUi },
			sessionManager: { getSessionId: () => "main-session" },
		};
		const call = (id: string, params: Record<string, unknown>) =>
			tool.execute(id, params, undefined, undefined, mainCtx as never);
		await call("c1", {
			action: "create",
			planId: "plan-tool",
			title: "Tool plan",
			rootBudgetLimit: 10000,
			tickets: [
				{ ticketId: "T1", kind: "param_card", title: "Card" },
				{ ticketId: "T2", kind: "task", title: "Compute", deps: ["T1"] },
			],
		});
		await call("c2", {
			action: "claim",
			planId: "plan-tool",
			ticketId: "T1",
			claimerId: "coord",
			attemptId: "a1",
		});
		await call("c3", { action: "submit_param_card", planId: "plan-tool", ticketId: "T1", card: SAMPLE_CARD });
		const frozen = await call("c4", {
			action: "confirm_freeze",
			planId: "plan-tool",
			ticketId: "T1",
			approvedBy: "dr-lin",
		});
		expect(confirmUi).toHaveBeenCalledTimes(1);
		expect((frozen.details as { carrier: { planSha256: string } }).carrier.planSha256).toBe(expectedSha);
		expect(listResearchPlans({ dataDir }).map((p) => p.planId)).toEqual(["plan-tool"]);
		expect(readResearchPlan("plan-tool", { dataDir })?.tickets).toHaveLength(2);
	} finally {
		db.close();
	}
	const roTools: string[] = [];
	piBotsReadOnly({
		events: { emit: vi.fn(), on: vi.fn(() => () => undefined) },
		registerTool: (t: { name: string }) => roTools.push(t.name),
		getAllTools: () => roTools.map((name) => ({ name })),
		on: vi.fn(),
	} as never);
	expect(roTools).not.toContain(RESEARCH_PLAN_TOOL_NAME);
});
