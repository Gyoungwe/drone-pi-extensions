import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDecisionPoint } from "./decision-point.js";
import { createRoutineScreen } from "./routine-screening.js";

const temps: string[] = [];
afterEach(() => {
	while (temps.length) {
		const dir = temps.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("T886 routine screening metadata", () => {
	it("populates screening metadata on model verdict and fallbackReason on fallback", async () => {
		const screenModel = createRoutineScreen({
			decide: async () => ({
				question: "routine-screening.v1",
				source: "model",
				engine: "laya-local",
				verdicts: { worth: { value: 0.25, confidence: 0.82 } },
			}),
		});
		const skipped = await screenModel({ botName: "lit", routineName: "daily", goal: "Low value check" });
		expect(skipped.run).toBe(false);
		expect(skipped.screening).toEqual({
			source: "model",
			engine: "laya-local",
			score: 0.25,
			threshold: 0.4,
			confidence: 0.82,
			skipped: true,
		});

		const screenFallback = createRoutineScreen({
			decide: async () => ({
				question: "routine-screening.v1",
				source: "fallback",
				engine: "hosted-jev",
				reason: "low-confidence",
				verdicts: { worth: { value: 1, confidence: null } },
			}),
		});
		const fb = await screenFallback({ botName: "lit", routineName: "daily", goal: "Check" });
		expect(fb.run).toBe(true);
		expect(fb.screening).toEqual({
			source: "fallback",
			engine: "hosted-jev",
			threshold: 0.4,
			skipped: false,
			fallbackReason: "low-confidence",
		});
	});
});

describe("T886 decision trail telemetry", () => {
	it("persists real latencyMs, engine, and rawConfidences for external harness decisions", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "drone-t886-trail-"));
		temps.push(agentDir);
		const point = createDecisionPoint({ agentDir: () => agentDir });
		await point.saveSettings({ enabled: true });

		const recorded = await point.recordExternalDecision({
			traceId: "trace-low-conf-1",
			question: "recall-gate.v1",
			input: { request: "check lab notes", projectTags: "project:atac", hasVault: true },
			jev: {
				model: "laya-local/drone-laya-zh-en-v1",
				engine: "laya-local",
				source: "fallback",
				reason: "low-confidence",
				verdicts: { needVault: [false, null], needSessionRecall: [false, null], needTemporal: [false, null] },
			},
			latencyMs: 142,
			rawMinConfidence: 0.51,
			rawConfidences: { needVault: 0.51, needSessionRecall: 0.82, needTemporal: 0.9 },
		});
		expect(recorded).toBe(true);

		const trail = JSON.parse(
			readFileSync(join(agentDir, "pi-fastbrain", "decision-trail.json"), "utf8"),
		) as Array<{
			latencyMs: number;
			engine?: string;
			rawConfidences?: Record<string, number>;
		}>;
		expect(trail).toHaveLength(1);
		expect(trail[0]).toMatchObject({
			latencyMs: 142,
			engine: "laya-local",
			rawConfidences: { needVault: 0.51, needSessionRecall: 0.82, needTemporal: 0.9 },
		});
	});
});
