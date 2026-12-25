import {
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { guardCompletedAt } from "./chronology.js";
import { listMemoryDir, readMemoryText } from "./entries.js";
import { runSleepHygiene, shouldRunSleepHygiene } from "./sleep-hygiene.js";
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

test("R1-1 [P0]: refuses symlinked .history.jsonl and symlinked .md without leaking external plaintext", async () => {
	const projectPath = makeTempDir("pi-r1-sym-");
	const outsideDir = makeTempDir("pi-r1-out-");
	const secretPath = join(outsideDir, "secret.txt");
	writeFileSync(secretPath, "TOP_SECRET_EXTERNAL_CONTENT_DO_NOT_LEAK\n", "utf8");

	const location = { layer: "project" as const, projectPath };
	const store = openMemoryLayer(location);
	store.save(USER_AUTHOR, { type: "project", name: "Note A", body: "Alpha genome pipeline." });
	store.save(USER_AUTHOR, { type: "project", name: "Note B", body: "Alpha genome pipeline v2." });

	const v1 = unitVec384(1.1, 0);
	const v2 = unitVec384(1.1, 0.004);
	const report = await runSleepHygiene({
		location,
		force: true,
		embedTexts: async () => ({ vectors: [v1, v2], fingerprint: "f:384", dimension: 384 }),
	});
	const proposal = report.layer2.proposals[0];

	// Replace .history.jsonl with a symlink to outside secret file.
	const historyPath = join(store.dir, ".history.jsonl");
	unlinkSync(historyPath);
	symlinkSync(secretPath, historyPath);

	await expect(applyMergeProposalAtomic({ location, proposal })).rejects.toThrow(/symlink/i);
	// Symlink must NOT be replaced by a materialized regular file containing external plaintext!
	expect(lstatSync(historyPath).isSymbolicLink()).toBe(true);

	// Also refuse symlinked .md inside memory dir on listMemoryDir / readMemoryText.
	unlinkSync(historyPath);
	symlinkSync(secretPath, join(store.dir, "project_escape.md"));
	expect(() => listMemoryDir(store.dir)).toThrow(/symlink/i);
	expect(() => readMemoryText(store.dir, "project_escape.md")).toThrow(/symlink/i);
});

test("R1-2a/2b [P0]: cleans up dirty new file on writeMergedEntry throw and archives primaryFile on new target", async () => {
	const projectPath = makeTempDir("pi-r1-p2-");
	const location = { layer: "project" as const, projectPath };
	const store = openMemoryLayer(location);
	store.save(USER_AUTHOR, { type: "project", name: "Target A1", body: "Cluster alpha note one." });
	store.save(USER_AUTHOR, { type: "project", name: "Target A2", body: "Cluster alpha note two." });

	const v1 = unitVec384(2.2, 0);
	const v2 = unitVec384(2.2, 0.004);
	const rep = await runSleepHygiene({
		location,
		force: true,
		embedTexts: async () => ({ vectors: [v1, v2], fingerprint: "f:384", dimension: 384 }),
	});
	const proposal = rep.layer2.proposals[0];

	// 2a: writeMergedEntry writes a new file and then throws -> dirty file must be removed!
	await expect(
		applyMergeProposalAtomic({
			location,
			proposal,
			writeMergedEntry: (entry) => {
				store.save(USER_AUTHOR, { ...entry, name: "Dirty New Target" });
				throw new Error("disk error after new file creation");
			},
		}),
	).rejects.toMatchObject({ code: "WRITE_FAILED" });
	expect(
		store
			.list()
			.map((e) => e.file)
			.sort(),
	).toEqual([proposal.primaryFile, ...proposal.secondaryFiles].sort());

	// 2b: writeMergedEntry writes to a new target file (no `file:` -> chooseFile allocates `-2.md`) -> primaryFile must ALSO be archived!
	const applied = await applyMergeProposalAtomic({
		location,
		proposal,
		writeMergedEntry: (entry) => store.save(USER_AUTHOR, { ...entry }),
	});
	expect(applied.archivedFiles).toContain(proposal.primaryFile);
	expect(applied.archivedFiles).toContain(proposal.secondaryFiles[0]);
	expect(store.list().length).toBe(1);
	expect(store.list()[0]?.file).toBe(applied.mergedFiles[0]);
});

test("R1-2c [P0]: surgical history rollback preserves concurrent revisions during writeVectors", async () => {
	const projectPath = makeTempDir("pi-r1-p2c-");
	const location = { layer: "project" as const, projectPath };
	const store = openMemoryLayer(location);
	store.save("bot:analyst", { type: "project", name: "Item 1", body: "Shared assay protocol." });
	store.save("bot:analyst", { type: "project", name: "Item 2", body: "Shared assay protocol extended." });
	const unrelated = store.save("bot:analyst", {
		type: "project",
		name: "Unrelated Note",
		body: "Completely separate topic.",
	});

	const v1 = unitVec384(3.3, 0);
	const v2 = unitVec384(3.3, 0.004);
	const v3 = unitVec384(9.9, 0);
	const rep = await runSleepHygiene({
		location,
		force: true,
		embedTexts: async (texts) => ({
			vectors: texts.map((t) => (t.includes("Unrelated") ? v3 : t.includes("Item 1") ? v1 : v2)),
			fingerprint: "f:384",
			dimension: 384,
		}),
	});
	const proposal = rep.layer2.proposals[0];

	const writer: MergeVectorWriter = {
		activeFingerprint: "f:384",
		activeDimension: 384,
		embedMergedEntries: async () => ({ vectors: [v1], fingerprint: "f:384", dimension: 384 }),
		writeVectors: async (records) => {
			// Concurrent bot edits during async writeVectors window!
			store.save("bot:analyst", {
				file: proposal.secondaryFiles[0],
				type: "project",
				name: "Item 2",
				body: "Concurrent update on secondary.",
			});
			store.save("bot:analyst", {
				file: unrelated.file,
				type: "project",
				name: "Unrelated Note",
				body: "Concurrent update on unrelated.",
			});
			return { written: records.length };
		},
	};

	await expect(applyMergeProposalAtomic({ location, proposal, vectorWriter: writer })).rejects.toMatchObject({
		code: "BASELINE_MISMATCH",
	});
	// Concurrent edits must NOT be falsely marked externallyModified or editedByUser!
	const secView = store.read(proposal.secondaryFiles[0]);
	const unrelView = store.read(unrelated.file);
	expect(secView?.externallyModified).toBe(false);
	expect(secView?.editedByUser).toBe(false);
	expect(unrelView?.externallyModified).toBe(false);
	expect(unrelView?.editedByUser).toBe(false);
});

test("R1-3 [P1]: strips poisoned expiresAt on permanent merge and preserves confirmed completedAt", async () => {
	const projectPath = makeTempDir("pi-r1-p3-");
	const location = { layer: "project" as const, projectPath };
	const store = openMemoryLayer(location);
	const tempEntry = store.save(USER_AUTHOR, {
		type: "project",
		name: "Batch 1 temp",
		body: "RNA-seq alignment batch 1.",
		expiresAt: "2026-12-30T00:00:00Z",
	});
	const permEntry = store.save(USER_AUTHOR, {
		type: "project",
		name: "Batch 1 perm",
		body: "RNA-seq alignment batch 1 — all 24 samples aligned.",
		completedAt: "2026-12-20",
		completionConfirmed: true,
	});
	const v1 = unitVec384(4.4, 0);
	const v2 = unitVec384(4.4, 0.003);
	const rep = await runSleepHygiene({
		location,
		now: new Date("2026-12-25T03:00:00Z"),
		force: true,
		embedTexts: async () => ({ vectors: [v1, v2], fingerprint: "f:384", dimension: 384 }),
	});
	// Poison proposal with temp primary + forged expiresAt.
	const baseProp = rep.layer2.proposals[0];
	const poisoned = {
		...baseProp,
		primaryFile: tempEntry.file,
		secondaryFiles: [permEntry.file],
		mergedEntry: { ...baseProp.mergedEntry, expiresAt: "2026-12-31T00:00:00Z" },
	};
	const applied = await applyMergeProposalAtomic({ location, proposal: poisoned });
	expect(applied.ok).toBe(true);
	const merged = store.read(tempEntry.file);
	expect(merged?.expiresAt).toBeUndefined();
	expect(merged?.completedAt).toBe("2026-12-20");
});

test("R1-4 [P1]: Promise != Completion resists dots in versions/filenames/abbrs and modals", () => {
	const blocked = [
		"I will upgrade to STAR 2.7 and get the alignment finished tomorrow",
		"计划明天升级 v1.2 并把差异表达分析完成了",
		"TODO: update config.json so the migration is done",
		"We plan to run QC (e.g. FastQC) until all samples are finished",
		"I'll get this finished tomorrow",
		"This task needs to be finished by Friday",
		"It must be completed before Monday",
		"He plans to get it done next week",
	];
	for (const text of blocked) {
		expect(guardCompletedAt("2026-12-25", text)).toBeUndefined();
	}
	expect(guardCompletedAt("2026-12-25", "Upgraded STAR to 2.7. All alignments finished today.")).toBe(
		"2026-12-25",
	);
});

test("R1-5 [P1]: pre-window 01:00 run does not drift into 01:00 catch-up-overdue next day", async () => {
	const projectPath = makeTempDir("pi-r1-p5-");
	const location = { layer: "project" as const, projectPath };
	const early = await runSleepHygiene({ location, now: new Date(2026, 11, 25, 1, 0, 0), force: true });
	expect(shouldRunSleepHygiene(early.state, new Date(2026, 11, 26, 1, 0, 0))).toEqual({
		due: false,
		reason: "not-due",
	});
	expect(shouldRunSleepHygiene(early.state, new Date(2026, 11, 26, 3, 0, 0))).toEqual({
		due: true,
		reason: "scheduled-window",
	});
});

test("R1-6 [P1] & R1-7 [P2]: isolates bad L2 cluster without truncation and keeps bot L1 fold non-user-protected", async () => {
	const projectPath = makeTempDir("pi-r1-p67-");
	const location = { layer: "project" as const, projectPath };
	const store = openMemoryLayer(location);

	// R1-7: two exact duplicate bot entries -> L1 fold must NOT forge editedByUser: true!
	store.save("bot:bio", { type: "project", name: "Bot Dup", body: "Use salmon 1.10 for quantification." });
	store.save("bot:bio2", { type: "project", name: "Bot Dup", body: "Use salmon 1.10 for quantification." });

	// R1-6: cluster 1 has angle-bracket tag rejected by validateMemoryWrite; cluster 2 is valid.
	store.save(USER_AUTHOR, {
		type: "project",
		name: "Tag A",
		body: "Input file <sample>.fastq.gz for run 1.",
	});
	store.save(USER_AUTHOR, {
		type: "project",
		name: "Tag B",
		body: "Input file <sample>.fastq.gz for run 2.",
	});
	store.save(USER_AUTHOR, { type: "project", name: "Valid A", body: "Use hg38 assembly for cohort alpha." });
	store.save(USER_AUTHOR, {
		type: "project",
		name: "Valid B",
		body: "Use hg38 assembly for cohort alpha v2.",
	});

	const vBad1 = unitVec384(5.1, 0);
	const vBad2 = unitVec384(5.1, 0.002);
	const vOk1 = unitVec384(8.2, 0);
	const vOk2 = unitVec384(8.2, 0.002);
	const vBot = unitVec384(1.9, 0);

	const rep = await runSleepHygiene({
		location,
		force: true,
		embedTexts: async (texts) => ({
			vectors: texts.map((t) =>
				t.includes("Tag A")
					? vBad1
					: t.includes("Tag B")
						? vBad2
						: t.includes("Valid A")
							? vOk1
							: t.includes("Valid B")
								? vOk2
								: vBot,
			),
			fingerprint: "f:384",
			dimension: 384,
		}),
	});
	// R1-7 assertion: folded bot entry stays editedByUser: false!
	const botEntry = store.list().find((e) => e.name === "Bot Dup");
	expect(rep.layer1.exactDuplicatesFolded).toBe(1);
	expect(botEntry?.editedByUser).toBe(false);
	expect(readFileSync(join(store.dir, botEntry?.file ?? ""), "utf8")).not.toContain("edited: user");

	// R1-6 assertion: valid sibling cluster survives and status is "extracted" (NOT "skipped-unavailable")!
	expect(rep.layer2.status).toBe("extracted");
	expect(rep.layer2.proposals.length).toBe(1);
	expect(rep.layer2.proposals[0]?.mergedEntry.name).toContain("Valid");
});
