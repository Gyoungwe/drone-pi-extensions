import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDecisionPoint } from "./decision-point.js";

const tempDirs: string[] = [];

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-jev-trail-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("recordExternalDecision -> decision-trail.json", () => {
	it("appends sanitized records to decision-trail.json when enabled=true and corpusCaptureEnabled=false", async () => {
		const agentDir = makeAgentDir();
		const dp = createDecisionPoint({
			agentDir: () => agentDir,
			now: () => Date.parse("2026-12-08T04:00:00.000Z"),
		});
		await dp.saveSettings({ enabled: true, corpusCaptureEnabled: false });

		const r1 = await dp.recordExternalDecision({
			traceId: "trace-mem-1",
			question: "memory-write-gate.v1",
			input: {
				toolName: "memory_save",
				layer: "project",
				title: "Adaptive MAD QC threshold",
				memoryFullText: "TOP_SECRET_MEMORY_BODY_SHOULD_BE_DROPPED",
				apiKey: "sk-live-secret-1234567890abcdef",
			},
			jev: {
				model: "jev-latest",
				source: "model",
				verdicts: { worthSaving: [true, 0.94] },
			},
		});
		expect(r1).toBe(true);

		const r2 = await dp.recordExternalDecision({
			traceId: "trace-bot-1",
			question: "bot-dispatch.v1",
			input: {
				userIntent: "Summarize mitochondrial QC notes",
				fileContent: "RAW_FILE_CONTENT_MUST_NOT_LEAK",
				sampleData: "SAMPLE_ROW_PATIENT_001",
			},
			jev: {
				model: "jev-latest",
				source: "model",
				verdicts: { shouldDispatch: [true, 0.91] },
			},
		});
		expect(r2).toBe(true);

		const trailPath = join(agentDir, "pi-fastbrain", "decision-trail.json");
		const raw = readFileSync(trailPath, "utf8");
		expect(raw).not.toContain("TOP_SECRET_MEMORY_BODY_SHOULD_BE_DROPPED");
		expect(raw).not.toContain("sk-live-secret-1234567890abcdef");
		expect(raw).not.toContain("RAW_FILE_CONTENT_MUST_NOT_LEAK");
		expect(raw).not.toContain("SAMPLE_ROW_PATIENT_001");

		const parsed = JSON.parse(raw) as Array<{ question: string; dropped: number; sent: { sha256: string } }>;
		expect(parsed).toHaveLength(2);
		expect(parsed[0]?.question).toBe("memory-write-gate.v1");
		expect(parsed[0]?.dropped).toBeGreaterThanOrEqual(2);
		expect(parsed[0]?.sent.sha256).toMatch(/^[a-f0-9]{64}$/);
		expect(parsed[1]?.question).toBe("bot-dispatch.v1");
		expect(parsed[1]?.dropped).toBeGreaterThanOrEqual(2);
	});

	it("returns false and does not append when both enabled and corpusCaptureEnabled are false", async () => {
		const agentDir = makeAgentDir();
		const dp = createDecisionPoint({ agentDir: () => agentDir });
		await dp.saveSettings({ enabled: false, corpusCaptureEnabled: false });

		const recorded = await dp.recordExternalDecision({
			traceId: "trace-off-1",
			question: "recall-gate.v1",
			input: { userMessage: "hello" },
			jev: {
				model: "jev-latest",
				source: "fallback",
				reason: "disabled",
				verdicts: { shouldRecall: [false, null] },
			},
		});
		expect(recorded).toBe(false);
	});
});

describe("recordExternalDecision trail gating and concurrency", () => {
	it("never writes the trail when enabled=false even if corpus capture is on", async () => {
		const agentDir = makeAgentDir();
		const dp = createDecisionPoint({ agentDir: () => agentDir, teacherRng: () => 1 });
		await dp.saveSettings({ enabled: false, corpusCaptureEnabled: true });
		await dp.recordExternalDecision({
			traceId: "trace-corpus-only",
			question: "recall-gate.v1",
			input: { userMessage: "hello" },
			jev: { model: "jev-latest", source: "model", verdicts: { shouldRecall: [true, 0.9] } },
		});
		expect(existsSync(join(agentDir, "pi-fastbrain", "decision-trail.json"))).toBe(false);
	});

	it("keeps decision-trail.json valid under concurrent external records", async () => {
		const agentDir = makeAgentDir();
		const dp = createDecisionPoint({ agentDir: () => agentDir });
		await dp.saveSettings({ enabled: true, corpusCaptureEnabled: false });
		const results = await Promise.all(
			Array.from({ length: 25 }, (_, i) =>
				dp.recordExternalDecision({
					traceId: `trace-burst-${i}`,
					question: "recall-gate.v1",
					input: { userMessage: `burst ${i}` },
					jev: { model: "jev-latest", source: "model", verdicts: { shouldRecall: [true, 0.9] } },
				}),
			),
		);
		expect(results.every(Boolean)).toBe(true);
		const parsed = JSON.parse(
			readFileSync(join(agentDir, "pi-fastbrain", "decision-trail.json"), "utf8"),
		) as unknown[];
		expect(parsed).toHaveLength(25);
	});
});
