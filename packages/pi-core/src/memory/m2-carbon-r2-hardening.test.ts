import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import { memoryHistory, readMemory, saveMemoryAsUser } from "../lib.js";
import { getAccessStatsMap, recordAccessHits } from "./access-stats.js";
import { guardCompletedAt } from "./chronology.js";
import { listMemoryDir } from "./entries.js";
import { readRevisions } from "./revisions.js";
import { runSleepHygiene } from "./sleep-hygiene.js";
import { applyMergeProposalAtomic, type MergeVectorWriter } from "./sleep-merge.js";
import { openMemoryLayer, USER_AUTHOR } from "./store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function unitVec384(seed: number, delta = 0): Float32Array {
	const v = new Float32Array(384);
	for (let i = 0; i < 384; i += 1) v[i] = Math.cos(seed * (i + 1)) + (i === 0 ? delta : 0);
	return v;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

test("R2-1 [P0]: PM-508 rollback preserves concurrent newly created user memory and its history", async () => {
	const projectPath = makeTempDir("pi-r2-1-");
	const location = { layer: "project" as const, projectPath };
	const store = openMemoryLayer(location);
	store.save(USER_AUTHOR, { type: "project", name: "Merge A", body: "Shared sequencing protocol." });
	store.save(USER_AUTHOR, { type: "project", name: "Merge B", body: "Shared sequencing protocol v2." });

	const v1 = unitVec384(6.1, 0);
	const v2 = unitVec384(6.1, 0.003);
	const report = await runSleepHygiene({
		location,
		force: true,
		embedTexts: async () => ({ vectors: [v1, v2], fingerprint: "fp:384", dimension: 384 }),
	});
	const proposal = report.layer2.proposals[0];

	let createdDuringEmbed = "";
	let createdDuringWriteVectors = "";
	const writer: MergeVectorWriter = {
		activeFingerprint: "fp:384",
		activeDimension: 384,
		embedMergedEntries: async () => {
			createdDuringEmbed = saveMemoryAsUser(location, {
				type: "user",
				name: "Concurrent Brand New Fact",
				body: "Critical new user memory saved while embedding.",
			}).file;
			return { vectors: [v1], fingerprint: "fp:384", dimension: 384 };
		},
		writeVectors: async () => {
			createdDuringWriteVectors = saveMemoryAsUser(location, {
				type: "user",
				name: "Concurrent Fact During Vector Write",
				body: "Second critical user memory saved during writeVectors.",
			}).file;
			throw new Error("simulated vector index failure");
		},
	};

	await expect(applyMergeProposalAtomic({ location, proposal, vectorWriter: writer })).rejects.toMatchObject({
		code: "INDEX_WRITE_FAILED",
	});

	// Both concurrent newly created user memories and their .history.jsonl revisions MUST remain 100% intact!
	expect(readMemory(location, createdDuringEmbed).entry?.body).toContain("Critical new user memory");
	expect(memoryHistory(location, createdDuringEmbed).revisions.length).toBe(1);
	expect(readMemory(location, createdDuringWriteVectors).entry?.body).toContain(
		"Second critical user memory",
	);
	expect(memoryHistory(location, createdDuringWriteVectors).revisions.length).toBe(1);
});

test("R2-2 [P1]: refuses symlinked .memory-access-stats.sqlite and symlinked globalDir without history", () => {
	const workDir = makeTempDir("pi-r2-2-work-");
	const outsideDir = makeTempDir("pi-r2-2-out-");
	const externalDb = join(outsideDir, "external.sqlite");
	const db = new DatabaseSync(externalDb);
	db.exec("CREATE TABLE sentinel (id INTEGER PRIMARY KEY);");
	db.close();

	const linkDb = join(workDir, ".memory-access-stats.sqlite");
	symlinkSync(externalDb, linkDb);
	const res = recordAccessHits(linkDb, [{ entryKey: "project:a.md", namespace: "project" }]);
	expect(res.ok).toBe(false);
	expect(res.error).toMatch(/symlink/i);
	expect(getAccessStatsMap(linkDb, ["project:a.md"]).size).toBe(0);

	// Verify external SQLite was NOT polluted with memory_access_stats table.
	const verifyDb = new DatabaseSync(externalDb);
	const tables = verifyDb
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_access_stats'")
		.all();
	verifyDb.close();
	expect(tables.length).toBe(0);

	// Symlinked globalDir without .history.jsonl must be refused by listMemoryDir and readRevisions.
	const symlinkGlobalDir = join(workDir, "global-link");
	symlinkSync(outsideDir, symlinkGlobalDir, "dir");
	expect(() => listMemoryDir(symlinkGlobalDir)).toThrow(/symlink/i);
	expect(() => readRevisions(symlinkGlobalDir)).toThrow(/symlink/i);
});

test("R2-3 [P2]: Promise != Completion blocks curly apostrophe, generic 'll, gonna, and about to", () => {
	const blocked = [
		"I’ll get this finished tomorrow",
		"That'll be done tomorrow",
		"This’ll be merged next week",
		"I'm gonna get this finished tomorrow",
		"We are about to get the PR merged",
	];
	for (const text of blocked) {
		expect(guardCompletedAt("2026-12-25", text)).toBeUndefined();
	}
});
