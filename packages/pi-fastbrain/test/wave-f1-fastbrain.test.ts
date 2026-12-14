import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openConfig } from "../src/config.js";
import { parseCalibrationFile } from "../src/decisions/calibration.js";
import { createDecisionCorpusStore } from "../src/decisions/corpus-store.js";
import { decisionMode, readStatus } from "../src/decisions/status.js";
import { createDecisionStore } from "../src/decisions/store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-fastbrain-f1-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("Wave F1 pi-fastbrain legacy config compatibility", () => {
	it("migrates legacy enabled+engine configs lacking mode to local or jev", async () => {
		const root = await makeTempDir();
		const dir = join(root, "pi-fastbrain");
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "decision-model.json"),
			JSON.stringify({ enabled: true, engine: "laya-local", corpusCaptureEnabled: true }),
		);

		expect(await readStatus(root)).toEqual({ mode: "local", keySet: false });
		const store = createDecisionStore(() => root);
		const settings = await store.readSettings();
		expect(settings.enabled).toBe(true);
		expect(settings.engine).toBe("laya-local");
		expect(settings.corpusCaptureEnabled).toBe(true);

		const cfg = openConfig(() => root);
		expect(await cfg.read()).toEqual({ mode: "local", keySet: false });

		await writeFile(
			join(dir, "decision-model.json"),
			JSON.stringify({ enabled: true, engine: "typesafe-cloud" }),
		);
		expect(await readStatus(root)).toEqual({ mode: "jev", keySet: false });
		expect((await store.readSettings()).engine).toBe("typesafe-cloud");

		await writeFile(
			join(dir, "decision-model.json"),
			JSON.stringify({ mode: null, enabled: true, engine: "laya-local" }),
		);
		expect(await readStatus(root)).toEqual({ mode: null, keySet: false });
		expect((await store.readSettings()).enabled).toBe(false);
		expect(decisionMode(undefined, { enabled: true, engine: "laya-local" })).toBe("local");
		expect(decisionMode(undefined, { enabled: true })).toBe("jev");
		expect(decisionMode(undefined, { enabled: false, engine: "laya-local" })).toBeNull();
	});
});

describe("Wave F1 pi-fastbrain config points and corpus exports", () => {
	it("exposes 6 decision point switches and corpus stats/export/clear through openConfig", async () => {
		const root = await makeTempDir();
		const cfg = openConfig(() => root);
		const initial = await cfg.readSettings();
		expect(initial.points.memoryWriteGate).toBe(true);
		expect(initial.corpusCaptureEnabled).toBe(false);
		expect(initial.corpusDir).toBe(cfg.corpusDir());

		const updated = await cfg.setPoints({ memoryWriteGate: false, turnRouting: false });
		expect(updated.points.memoryWriteGate).toBe(false);
		expect(updated.points.turnRouting).toBe(false);
		expect(updated.points.recallGate).toBe(true);

		const captured = await cfg.setCorpusCaptureEnabled(true);
		expect(captured.corpusCaptureEnabled).toBe(true);

		const corpus = createDecisionCorpusStore(() => root);
		await corpus.append({
			v: 1,
			traceId: "trace-f1-1",
			t: "2026-12-15T00:00:00.000Z",
			question: "memory-write-gate.v1",
			input: { prompt: "Always use hg38", answer: "Noted" },
			jev: {
				model: "drone-laya-zh-en-v1",
				source: "model",
				verdicts: { worthMemory: [true, 0.92], worthVault: [false, 0.1] },
			},
			teacher: null,
			outcome: { licenseTier: "user-outcome", userAction: "accepted" },
		});

		const stats = await cfg.getCorpusStats();
		expect(stats.total).toBe(1);
		expect(stats.withOutcome).toBe(1);
		expect(stats.byQuestion["memory-write-gate.v1"]).toBe(1);

		const exportPath = join(root, "export.jsonl");
		const exported = await cfg.exportCorpus("clean-open", exportPath);
		expect(exported.count).toBe(1);
		expect(await readFile(exportPath, "utf8")).toContain("trace-f1-1");

		const cleared = await cfg.clearCorpus();
		expect(cleared.cleared).toBe(1);
		expect((await cfg.getCorpusStats()).total).toBe(0);
	});
});

describe("Wave F1 pi-fastbrain memory-write-gate calibration label independence", () => {
	const makeLine = (
		verdicts: Record<string, [boolean, number]>,
		userAction: "accepted" | "edited" | "rejected" | "dismissed",
	) =>
		JSON.stringify({
			v: 1,
			traceId: `trace-${userAction}`,
			t: "2026-12-15T00:00:00.000Z",
			question: "memory-write-gate.v1",
			input: { prompt: "User preference", answer: "Saved" },
			jev: { model: "drone-laya-zh-en-v1", source: "model", verdicts },
			teacher: null,
			outcome: { licenseTier: "user-outcome", userAction },
		});

	it("updates only worthMemory on memory proposal feedback without rewarding worthVault", () => {
		const bothPositive = {
			worthMemory: [true, 0.9] as [boolean, number],
			worthVault: [true, 0.85] as [boolean, number],
		};
		const accepted = parseCalibrationFile(makeLine(bothPositive, "accepted"));
		expect(accepted[0]?.expected).toEqual({ worthMemory: true });
		expect(accepted[0]?.expected).not.toHaveProperty("worthVault");

		const edited = parseCalibrationFile(makeLine(bothPositive, "edited"));
		expect(edited[0]?.expected).toEqual({ worthMemory: true });
		expect(edited[0]?.expected).not.toHaveProperty("worthVault");

		const rejected = parseCalibrationFile(makeLine(bothPositive, "rejected"));
		expect(rejected[0]?.expected).toEqual({ worthMemory: false });
		expect(rejected[0]?.expected).not.toHaveProperty("worthVault");

		const dismissed = parseCalibrationFile(makeLine(bothPositive, "dismissed"));
		expect(dismissed[0]?.expected).toEqual({ worthMemory: false });
		expect(dismissed[0]?.expected).not.toHaveProperty("worthVault");

		const vaultOnly = {
			worthMemory: [false, 0.2] as [boolean, number],
			worthVault: [true, 0.88] as [boolean, number],
		};
		const acceptedVaultOnly = parseCalibrationFile(makeLine(vaultOnly, "accepted"));
		expect(acceptedVaultOnly[0]?.expected).toEqual({ worthMemory: false });
		expect(acceptedVaultOnly[0]?.expected).not.toHaveProperty("worthVault");
	});
});
