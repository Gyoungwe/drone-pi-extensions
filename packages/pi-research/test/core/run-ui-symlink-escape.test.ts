import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getResearchRun } from "../../src/core/research-run-ui.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("pi-research run UI symlink escape protection", () => {
	it("does not hash or expose files reached via symlink outside runDir", async () => {
		const resultsRoot = mkdtempSync(join(tmpdir(), "pi-res-sym-root-"));
		const outside = mkdtempSync(join(tmpdir(), "pi-res-sym-out-"));
		tempDirs.push(resultsRoot, outside);

		const secretFile = join(outside, "secret.txt");
		writeFileSync(secretFile, "top-secret-payload", "utf8");

		const runDir = join(resultsRoot, "demo-topic", "run-1");
		mkdirSync(join(runDir, "sources"), { recursive: true });
		symlinkSync(secretFile, join(runDir, "sources", "escape.txt"));
		writeFileSync(
			join(runDir, "metadata.json"),
			JSON.stringify({ run_id: "run-1", topic: "demo-topic", status: "completed" }),
			"utf8",
		);
		writeFileSync(
			join(runDir, "sources", "download-manifest.json"),
			JSON.stringify({ items: [{ path: "sources/escape.txt", status: "downloaded" }] }),
			"utf8",
		);

		const detail = await getResearchRun({ resultsRoot, runId: "run-1" });
		const entry = detail.sources.find((item: { path: string }) => item.path === "sources/escape.txt");
		expect(entry).toBeDefined();
		expect(entry.location).toBeNull();
	});
});
