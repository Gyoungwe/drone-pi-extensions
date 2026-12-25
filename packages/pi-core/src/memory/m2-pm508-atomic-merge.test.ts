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

test("PM-508 fault 3: vector index write failure rolls back merged memory and keeps all sources intact", async () => {
	const { location, store, proposal, primaryBefore, secondaryBefore } = await setupProposalFixture();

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
			},
		}),
	).rejects.toBeInstanceOf(SleepMergeError);

	expect(readFileSync(join(store.dir, proposal.primaryFile), "utf8")).toBe(primaryBefore);
	expect(readFileSync(join(store.dir, proposal.secondaryFiles[0]), "utf8")).toBe(secondaryBefore);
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
