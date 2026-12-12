import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDecisionPoint } from "../src/decisions/decision-point.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-decision-points-"));
	dirs.push(dir);
	return dir;
}

describe("decision point per-point switches", () => {
	it("defaults all 3 points to true, preserves them on partial save/key changes, and skips routine-screening when disabled", async () => {
		const agentDir = makeAgentDir();
		const fetchSpy = vi.fn<typeof fetch>();
		const point = createDecisionPoint({
			agentDir: () => agentDir,
			baseUrl: "http://127.0.0.1:1/v1/",
			fetch: fetchSpy,
		});

		await point.setApiKey("sk-point-test");
		const initial = await point.saveSettings({ enabled: true });
		expect(initial.points).toEqual({
			catalogClassify: true,
			turnRouting: true,
			routineScreening: true,
			recallGate: true,
			recallRerank: true,
			memoryWriteGate: true,
		});
		expect(initial.corpusCaptureEnabled).toBe(false);

		const updated = await point.saveSettings({
			enabled: true,
			points: {
				catalogClassify: true,
				turnRouting: false,
				routineScreening: false,
				recallGate: true,
				recallRerank: false,
				memoryWriteGate: true,
			},
		});
		expect(updated.points).toEqual({
			catalogClassify: true,
			turnRouting: false,
			routineScreening: false,
			recallGate: true,
			recallRerank: false,
			memoryWriteGate: true,
		});

		// Saving only `enabled` preserves stored per-point switches.
		const preserved = await point.saveSettings({ enabled: false });
		expect(preserved.points).toEqual(updated.points);
		await point.saveSettings({ enabled: true });

		// With routineScreening=false, routine-screening.v1 falls back with zero network calls.
		const decision = await point.decide({
			question: "routine-screening.v1",
			input: { kind: "literature", goal: "Check new papers" },
		});
		expect(decision).toMatchObject({ source: "fallback", reason: "disabled" });
		expect(fetchSpy).not.toHaveBeenCalled();

		// Key rotation & clear also preserve per-point switches.
		expect((await point.setApiKey("sk-point-test-2")).points).toEqual(updated.points);
		expect((await point.clearApiKey()).points).toEqual(updated.points);
	});
});
