import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runSleepHygiene, type SleepMergeProposal } from "./sleep-hygiene.js";
import { applyMergeProposalAtomic, type MergeVectorWriter, SleepMergeError } from "./sleep-merge.js";
import { openMemoryLayer, USER_AUTHOR } from "./store.js";

const tempDirs: string[] = [];

function makeTempProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-core-pm508-"));
	tempDirs.push(dir);
	return dir;
}

function unitVec384(seed: number, delta = 0): Float32Array {
	const v = new Float32Array(384);
	for (let i = 0; i < 384; i += 1) v[i] = Math.cos(seed * (i + 1)) + (i === 0 ? delta : 0);
	return v;
}

async function setupProposalFixture() {
	const projectPath = makeTempProject();
	const location = { layer: "project" as const, projectPath };
	const store = openMemoryLayer(location);

	store.save(USER_AUTHOR, {
		type: "project",
		name: "Cluster A primary",
		body: "Use GRCh38 reference genome for all human alignments.",
		sentAt: "2024-02-14T08:15:00+08:00",
		savedAt: "2026-12-25T10:00:00+08:00",
	});
	store.save(USER_AUTHOR, {
		type: "project",
		name: "Cluster A secondary",
		body: "Use GRCh38 reference genome for human alignments and STAR index v2.7.",
		sentAt: "2025-11-20T16:00:00+08:00",
		savedAt: "2026-12-25T11:00:00+08:00",
	});

	const v1 = unitVec384(2.1, 0);
	const v2 = unitVec384(2.1, 0.005);
	const report = await runSleepHygiene({
		location,
		now: new Date("2026-12-25T03:00:00+08:00"),
		force: true,
		embedTexts: async (texts) => ({
			vectors: texts.map((_, idx) => (idx === 0 ? v1 : v2)),
			fingerprint: "local:multilingual-e5-small:384",
			dimension: 384,
		}),
	});
	expect(report.layer2.proposals.length).toBe(1);
	const proposal: SleepMergeProposal = report.layer2.proposals[0];
	const primaryBefore = readFileSync(join(store.dir, proposal.primaryFile), "utf8");
	const secondaryBefore = readFileSync(join(store.dir, proposal.secondaryFiles[0]), "utf8");
	return { location, store, proposal, primaryBefore, secondaryBefore };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

test("PM-508: succeeds in strict order (validate vectors -> write memory & vectors -> archive sources)", async () => {
	const { location, store, proposal } = await setupProposalFixture();
	const steps: string[] = [];
	const vectorWriter: MergeVectorWriter = {
		activeFingerprint: "local:multilingual-e5-small:384",
		activeDimension: 384,
		embedMergedEntries: async (entries) => {
			steps.push("embed");
			return {
				vectors: entries.map(() => unitVec384(2.1, 0)),
				fingerprint: "local:multilingual-e5-small:384",
				dimension: 384,
			};
		},
		writeVectors: async (records) => {
			steps.push("writeVectors");
			expect(store.read(proposal.secondaryFiles[0])).not.toBeNull();
			return { written: records.length };
		},
	};

	const result = await applyMergeProposalAtomic({ location, proposal, vectorWriter });
	expect(result.ok).toBe(true);
	expect(steps).toEqual(["embed", "writeVectors"]);
	expect(result.preservedSentAt).toBe("2024-02-14T08:15:00+08:00");
	expect(result.archivedFiles).toEqual(proposal.secondaryFiles);
	expect(result.vectorCount).toBe(1);
	expect(store.read(proposal.primaryFile)?.sentAt).toBe("2024-02-14T08:15:00+08:00");
	expect(store.read(proposal.primaryFile)?.body).toContain("STAR index v2.7");
	expect(store.read(proposal.secondaryFiles[0])).toBeNull();
});

test("PM-508 fault 1: vector fingerprint/dimension mismatch leaves 100% of sources untouched", async () => {
	const { location, store, proposal, primaryBefore, secondaryBefore } = await setupProposalFixture();
	const writeVectors = vi.fn(async () => ({ written: 1 }));

	await expect(
		applyMergeProposalAtomic({
			location,
			proposal,
			vectorWriter: {
				activeFingerprint: "local:multilingual-e5-small:384",
				activeDimension: 384,
				embedMergedEntries: async () => ({
					vectors: [unitVec384(1.0)],
					fingerprint: "ollama:nomic-embed-text:768",
					dimension: 384,
				}),
				writeVectors,
			},
		}),
	).rejects.toMatchObject({ name: "SleepMergeError", code: "VECTOR_VALIDATION_FAILED" });
	expect(writeVectors).not.toHaveBeenCalled();

	await expect(
		applyMergeProposalAtomic({
			location,
			proposal,
			vectorWriter: {
				activeFingerprint: "local:multilingual-e5-small:384",
				activeDimension: 384,
				embedMergedEntries: async () => ({
					vectors: [new Float32Array(128)],
					fingerprint: "local:multilingual-e5-small:384",
					dimension: 128,
				}),
				writeVectors,
			},
		}),
	).rejects.toBeInstanceOf(SleepMergeError);

	expect(readFileSync(join(store.dir, proposal.primaryFile), "utf8")).toBe(primaryBefore);
	expect(readFileSync(join(store.dir, proposal.secondaryFiles[0]), "utf8")).toBe(secondaryBefore);
	expect(store.list().length).toBe(2);
});

test("PM-508 fault 2: merged memory write failure leaves 100% of sources intact", async () => {
	const { location, store, proposal, primaryBefore, secondaryBefore } = await setupProposalFixture();

	await expect(
		applyMergeProposalAtomic({
			location,
			proposal,
			writeMergedEntry: () => {
				throw new Error("simulated disk full during merged memory write");
			},
		}),
	).rejects.toMatchObject({ name: "SleepMergeError", code: "WRITE_FAILED" });

	expect(readFileSync(join(store.dir, proposal.primaryFile), "utf8")).toBe(primaryBefore);
	expect(readFileSync(join(store.dir, proposal.secondaryFiles[0]), "utf8")).toBe(secondaryBefore);
	expect(store.list().length).toBe(2);
});

test("PM-508 fault 3: vector index write failure rolls back merged memory, history, and vectors", async () => {
	const { location, store, proposal, primaryBefore, secondaryBefore } = await setupProposalFixture();
	const historyBefore = readFileSync(join(store.dir, ".history.jsonl"), "utf8");
	const rollbackVectors = vi.fn(async () => undefined);

	await expect(
		applyMergeProposalAtomic({
			location,
			proposal,
			vectorWriter: {
				activeFingerprint: "local:multilingual-e5-small:384",
				activeDimension: 384,
				embedMergedEntries: async () => ({
					vectors: [unitVec384(2.1)],
					fingerprint: "local:multilingual-e5-small:384",
					dimension: 384,
				}),
				writeVectors: async () => {
					throw new Error("simulated sqlite vector index failure");
				},
				rollbackVectors,
			},
		}),
	).rejects.toMatchObject({ name: "SleepMergeError", code: "INDEX_WRITE_FAILED" });

	expect(rollbackVectors).toHaveBeenCalledWith([proposal.primaryFile]);
	expect(readFileSync(join(store.dir, proposal.primaryFile), "utf8")).toBe(primaryBefore);
	expect(readFileSync(join(store.dir, proposal.secondaryFiles[0]), "utf8")).toBe(secondaryBefore);
	expect(readFileSync(join(store.dir, ".history.jsonl"), "utf8")).toBe(historyBefore);
	expect(store.read(proposal.primaryFile)?.externallyModified).toBe(false);
	expect(store.list().length).toBe(2);
});

test("PM-508 fault 4: vector write count mismatch triggers full rollback", async () => {
	const { location, store, proposal, primaryBefore, secondaryBefore } = await setupProposalFixture();
	const rollbackVectors = vi.fn(async () => undefined);

	await expect(
		applyMergeProposalAtomic({
			location,
			proposal,
			vectorWriter: {
				activeFingerprint: "local:multilingual-e5-small:384",
				activeDimension: 384,
				embedMergedEntries: async () => ({
					vectors: [unitVec384(2.1)],
					fingerprint: "local:multilingual-e5-small:384",
					dimension: 384,
				}),
				writeVectors: async () => ({ written: 0 }),
				rollbackVectors,
			},
		}),
	).rejects.toMatchObject({ name: "SleepMergeError", code: "COUNT_MISMATCH" });

	expect(rollbackVectors).toHaveBeenCalledWith([proposal.primaryFile]);
	expect(readFileSync(join(store.dir, proposal.primaryFile), "utf8")).toBe(primaryBefore);
	expect(readFileSync(join(store.dir, proposal.secondaryFiles[0]), "utf8")).toBe(secondaryBefore);
	expect(store.list().length).toBe(2);
});

test("PM-508 fault 5a: rejects missing baselineHash and colliding or duplicate sources", async () => {
	const { location, store, proposal, primaryBefore, secondaryBefore } = await setupProposalFixture();
	await expect(
		applyMergeProposalAtomic({ location, proposal: { ...proposal, baselineHashes: {} } }),
	).rejects.toMatchObject({ code: "BASELINE_MISMATCH" });
	await expect(
		applyMergeProposalAtomic({
			location,
			proposal: { ...proposal, secondaryFiles: [proposal.primaryFile, ...proposal.secondaryFiles] },
		}),
	).rejects.toMatchObject({ code: "BASELINE_MISMATCH" });
	await expect(
		applyMergeProposalAtomic({
			location,
			proposal: { ...proposal, secondaryFiles: [proposal.secondaryFiles[0], proposal.secondaryFiles[0]] },
		}),
	).rejects.toMatchObject({ code: "BASELINE_MISMATCH" });
	await expect(
		applyMergeProposalAtomic({
			location,
			proposal,
			writeMergedEntry: () => ({ file: proposal.secondaryFiles[0], revisionId: 999 }),
		}),
	).rejects.toMatchObject({ code: "WRITE_FAILED" });
	expect(readFileSync(join(store.dir, proposal.primaryFile), "utf8")).toBe(primaryBefore);
	expect(readFileSync(join(store.dir, proposal.secondaryFiles[0]), "utf8")).toBe(secondaryBefore);
});

test("PM-508 fault 5b: rolls back primary, archived secondaries, and vectors on mid-archive drift", async () => {
	const { location, store } = await setupProposalFixture();
	store.save(USER_AUTHOR, {
		type: "project",
		name: "Cluster A tertiary",
		body: "Use GRCh38 reference genome for human alignments and STAR index v2.7.11a.",
		sentAt: "2025-12-01T10:00:00+08:00",
	});
	const report = await runSleepHygiene({
		location,
		now: new Date("2026-12-25T03:00:00+08:00"),
		force: true,
		embedTexts: async (texts) => ({
			vectors: texts.map((_, idx) => unitVec384(2.1, idx * 0.002)),
			fingerprint: "local:multilingual-e5-small:384",
			dimension: 384,
		}),
	});
	const multi = report.layer2.proposals[0];
	expect(multi.secondaryFiles.length).toBe(2);
	const rollbackVectors = vi.fn(async () => undefined);
	const sec0Before = readFileSync(join(store.dir, multi.secondaryFiles[0]), "utf8");
	const priBefore = readFileSync(join(store.dir, multi.primaryFile), "utf8");
	await expect(
		applyMergeProposalAtomic({
			location,
			proposal: multi,
			vectorWriter: {
				activeFingerprint: "local:multilingual-e5-small:384",
				activeDimension: 384,
				embedMergedEntries: async (entries) => ({
					vectors: entries.map(() => unitVec384(2.1)),
					fingerprint: "local:multilingual-e5-small:384",
					dimension: 384,
				}),
				writeVectors: async (records) => {
					store.save(USER_AUTHOR, {
						file: multi.secondaryFiles[1],
						type: "project",
						name: "Concurrent edit",
						body: "User edited concurrently during vector write.",
					});
					return { written: records.length };
				},
				rollbackVectors,
			},
		}),
	).rejects.toMatchObject({ code: "BASELINE_MISMATCH" });

	expect(rollbackVectors).toHaveBeenCalledWith([multi.primaryFile]);
	expect(readFileSync(join(store.dir, multi.primaryFile), "utf8")).toBe(priBefore);
	expect(readFileSync(join(store.dir, multi.secondaryFiles[0]), "utf8")).toBe(sec0Before);
	expect(store.read(multi.secondaryFiles[1])?.body).toContain("User edited concurrently");
});
