import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDecisionStore, DEFAULT_DECISION_SETTINGS } from "./store.js";

const tempDirs: string[] = [];

async function makeTempAgentDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "drone-decision-store-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("createDecisionStore local Laya settings persistence", () => {
	it("defaults engine to typesafe-cloud and localModelDir to null for legacy files", async () => {
		const agentDir = await makeTempAgentDir();
		const store = createDecisionStore(() => agentDir);
		const dronePath = join(agentDir, "pi-fastbrain");
		await store.writeSettings({ ...DEFAULT_DECISION_SETTINGS, enabled: true });
		// Overwrite with legacy JSON lacking engine and localModelDir
		await writeFile(
			join(dronePath, "decision-model.json"),
			JSON.stringify({
				mode: "jev",
				points: DEFAULT_DECISION_SETTINGS.points,
				corpusCaptureEnabled: false,
			}),
		);

		const read = await store.readSettings();
		expect(read.engine).toBe("typesafe-cloud");
		expect(read.localModelDir).toBeNull();
		expect(read.enabled).toBe(true);
	});

	it("persists engine and localModelDir under drone/decision-model.json without touching settings.json", async () => {
		const agentDir = await makeTempAgentDir();
		const store = createDecisionStore(() => agentDir);

		const updated = await store.updateSettings((cur) => ({
			...cur,
			enabled: true,
			engine: "laya-local",
			localModelDir: "  /custom/laya-model  ",
		}));
		expect(updated.engine).toBe("laya-local");
		expect(updated.localModelDir).toBe("/custom/laya-model");

		const raw = JSON.parse(await readFile(join(agentDir, "pi-fastbrain", "decision-model.json"), "utf8"));
		expect(raw.engine).toBe("laya-local");
		expect(raw.localModelDir).toBe("/custom/laya-model");

		await expect(readFile(join(agentDir, "settings.json"), "utf8")).rejects.toThrow();

		const cleared = await store.updateSettings((cur) => ({
			...cur,
			engine: "typesafe-cloud",
			localModelDir: "   ",
		}));
		expect(cleared.engine).toBe("typesafe-cloud");
		expect(cleared.localModelDir).toBeNull();
	});
});
