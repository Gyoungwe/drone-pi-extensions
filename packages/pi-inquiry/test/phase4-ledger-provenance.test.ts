import { lstat, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it as base, expect } from "vitest";
import { context, loadEntries, workspace } from "./helpers/fake-pi.js";

type Dirs = Awaited<ReturnType<typeof workspace>>;
const it = base.extend<{ dirs: Dirs }>({
	// biome-ignore lint/correctness/noEmptyPattern: Vitest requires destructuring for fixtures without dependencies.
	dirs: async ({}, use) => {
		const dirs = await workspace();
		try {
			await use(dirs);
		} finally {
			await dirs.close();
		}
	},
});

const exists = (path: string) =>
	lstat(path).then(
		() => true,
		() => false,
	);

const sampleGraphPayload = (planSha: string, manifestSha: string) => ({
	nodes: [
		{
			kind: "literature",
			id: "lit:10.1038/s41586-024-00001-x",
			doi: "10.1038/s41586-024-00001-x",
			pmid: "38123456",
			passageQuote: "TP53 upregulation drives apoptosis under stress.",
			section: "Results · Figure 2",
		},
		{
			kind: "hypothesis",
			id: "hyp:hyp-tp53",
			inquiryId: "inq-001",
			hypothesisId: "hyp-tp53",
			planSha256: planSha,
			statement: "Drug X elevates TP53 expression in treated cohort.",
		},
		{
			kind: "capsule",
			id: "cap:run-42",
			runId: "run-42",
			capsuleId: "ckpt-42",
			manifestSha256: manifestSha,
			scriptPath: "scripts/run_deseq2.R",
			tableRowPointer: "results/de_results.csv#gene=TP53",
		},
		{
			kind: "claim",
			id: "claim:fig2a-tp53",
			claimId: "fig2a-tp53",
			manuscriptLocation: "Results §2.1, Fig 2a",
			reportedStatistic: "log2FC=2.41, padj=1.2e-6",
			summary: "TP53 is significantly upregulated in treated samples.",
		},
	],
	edges: [
		{ from: "lit:10.1038/s41586-024-00001-x", to: "hyp:hyp-tp53", relation: "motivates" },
		{ from: "hyp:hyp-tp53", to: "cap:run-42", relation: "tests" },
		{ from: "cap:run-42", to: "claim:fig2a-tp53", relation: "supports" },
	],
});

async function seedLedgerAttempts(
	pi: Awaited<ReturnType<typeof loadEntries>>,
	ctx: ReturnType<typeof context>,
) {
	const planSha = "a".repeat(64);
	await pi.call(
		"experiment_ledger_record",
		{
			attemptId: "exp-1",
			hypothesisId: "hyp-tp53",
			inputDatasetDigest: "sha256:dataset-v1",
			parametersDiff: { normalization: "raw-counts", covariateAdjust: false },
			planSha256: planSha,
			keyMetrics: { padj: 0.42, log2FC: 0.18 },
			outcome: "negative",
			negativeFindingNote: "Unadjusted lane batch masks signal; do not rerun without lane covariate",
		},
		ctx,
	);
	await pi.call(
		"experiment_ledger_record",
		{
			attemptId: "exp-2",
			hypothesisId: "hyp-tp53",
			parentAttemptId: "exp-1",
			inputDatasetDigest: "sha256:dataset-v1",
			parametersDiff: { normalization: "vst", covariateAdjust: "lane+sex" },
			planSha256: planSha,
			keyMetrics: { padj: 1.2e-6, log2FC: 2.41 },
			outcome: "positive",
		},
		ctx,
	);
	await pi.call(
		"experiment_ledger_record",
		{
			attemptId: "exp-3",
			hypothesisId: "hyp-alt-pathway",
			inputDatasetDigest: "sha256:dataset-v1",
			outcome: "failed",
			negativeFindingNote: "Solver diverged under zero-inflated model; avoid NB-ZINB on n=6",
		},
		ctx,
	);
}

it("persists positive and negative experiment ledger attempts across sessions and enforces trust", async ({
	dirs,
}) => {
	const piA = await loadEntries(dirs.leases);
	const ctx = context(dirs.cwd);
	const emptySummary = await piA.call("experiment_ledger_read", { action: "summary" }, ctx);
	expect(emptySummary.totalAttempts).toBe(0);
	expect(await exists(join(dirs.cwd, ".pi"))).toBe(false);

	await expect(
		piA.call(
			"experiment_ledger_record",
			{ hypothesisId: "hyp-tp53", inputDatasetDigest: "sha256:dataset-v1", outcome: "negative" },
			context(dirs.cwd, { isProjectTrusted: () => false }),
		),
	).rejects.toThrow(/trust this project/i);

	await seedLedgerAttempts(piA, ctx);

	const piB = await loadEntries(dirs.leases);
	const summary = await piB.call("experiment_ledger_read", { action: "summary" }, ctx);
	expect(summary.totalAttempts).toBe(3);
	expect(summary.countsByOutcome).toEqual({ positive: 1, negative: 1, inconclusive: 0, failed: 1 });
	expect((summary.verifiedPositives as Array<{ attemptId: string }>).map((e) => e.attemptId)).toEqual([
		"exp-2",
	]);
	expect((summary.doNotRerunNegatives as Array<{ attemptId: string }>).map((e) => e.attemptId)).toEqual([
		"exp-1",
	]);
	expect((summary.executionFailures as Array<{ attemptId: string }>).map((e) => e.attemptId)).toEqual([
		"exp-3",
	]);
	expect(String(summary.recoveryPrompt)).toContain(
		"Scientific negative results (do not rerun identical design):",
	);
	expect(String(summary.recoveryPrompt)).toContain(
		"Execution/environment failures (runtime errors; fix environment before retrying):",
	);
	const negativesOnly = await piB.call(
		"experiment_ledger_read",
		{ action: "negatives", hypothesisId: "hyp-tp53" },
		ctx,
	);
	expect(negativesOnly.count).toBe(1);
});

it("traces unified 4-node provenance graph backward from claim and forward from DOI", async ({ dirs }) => {
	const pi = await loadEntries(dirs.leases);
	const ctx = context(dirs.cwd);
	const planSha = "b".repeat(64);
	await pi.call("provenance_graph_record", sampleGraphPayload(planSha, "c".repeat(64)), ctx);

	const backwardByClaim = await pi.call(
		"provenance_graph_query",
		{ direction: "backward", claimId: "fig2a-tp53" },
		ctx,
	);
	expect((backwardByClaim.capsules as Array<{ tableRowPointer?: string }>)[0]?.tableRowPointer).toBe(
		"results/de_results.csv#gene=TP53",
	);
	expect((backwardByClaim.capsules as Array<{ scriptPath?: string }>)[0]?.scriptPath).toBe(
		"scripts/run_deseq2.R",
	);
	expect((backwardByClaim.hypotheses as Array<{ planSha256?: string }>)[0]?.planSha256).toBe(planSha);
	expect((backwardByClaim.literature as Array<{ doi?: string }>)[0]?.doi).toBe("10.1038/s41586-024-00001-x");

	const backwardByStat = await pi.call(
		"provenance_graph_query",
		{ direction: "backward", reportedStatistic: "padj=1.2e-6" },
		ctx,
	);
	expect((backwardByStat.literature as Array<{ pmid?: string }>)[0]?.pmid).toBe("38123456");

	const forwardByDoi = await pi.call(
		"provenance_graph_query",
		{ direction: "forward", doi: "10.1038/s41586-024-00001-x" },
		ctx,
	);
	expect((forwardByDoi.hypotheses as Array<{ hypothesisId: string }>)[0]?.hypothesisId).toBe("hyp-tp53");
	expect((forwardByDoi.capsules as Array<{ runId: string }>)[0]?.runId).toBe("run-42");
	expect((forwardByDoi.claims as Array<{ claimId: string }>)[0]?.claimId).toBe("fig2a-tp53");
});

it("handles cyclic provenance graphs without infinite loops and blocks untrusted reads or symlinks", async ({
	dirs,
}) => {
	const pi = await loadEntries(dirs.leases);
	const ctx = context(dirs.cwd);
	await pi.call(
		"provenance_graph_record",
		{
			nodes: [
				{ kind: "literature", id: "lit:cycle", doi: "10.1000/cycle" },
				{ kind: "hypothesis", id: "hyp:cycle", hypothesisId: "hyp-cycle" },
				{
					kind: "claim",
					id: "claim:cycle",
					claimId: "claim-cycle",
					manuscriptLocation: "Fig 1",
					reportedStatistic: "p=0.01",
				},
			],
			edges: [
				{ from: "lit:cycle", to: "hyp:cycle", relation: "motivates" },
				{ from: "hyp:cycle", to: "claim:cycle", relation: "supports" },
				{ from: "claim:cycle", to: "lit:cycle", relation: "derived_from" },
				{ from: "hyp:cycle", to: "hyp:cycle", relation: "derived_from" },
			],
		},
		ctx,
	);

	const backward = await pi.call(
		"provenance_graph_query",
		{ direction: "backward", claimId: "claim-cycle" },
		ctx,
	);
	expect((backward.literature as Array<{ id: string }>).map((n) => n.id)).toEqual(["lit:cycle"]);
	expect((backward.edges as unknown[]).length).toBe(4);

	const forward = await pi.call(
		"provenance_graph_query",
		{ direction: "forward", doi: "10.1000/cycle" },
		ctx,
	);
	expect((forward.claims as Array<{ id: string }>).map((n) => n.id)).toEqual(["claim:cycle"]);

	// Untrusted workspace must block read-only Phase 4 tools too
	const untrusted = context(dirs.cwd, { isProjectTrusted: () => false });
	await expect(pi.call("experiment_ledger_read", { action: "summary" }, untrusted)).rejects.toThrow(
		/trust this project/i,
	);
	await expect(pi.call("provenance_graph_query", { direction: "snapshot" }, untrusted)).rejects.toThrow(
		/trust this project/i,
	);

	// Symlink at ledger path must be rejected on read
	const inquiryDir = join(dirs.cwd, ".pi", "drone", "inquiry");
	await mkdir(inquiryDir, { recursive: true });
	await mkdir(dirs.leases, { recursive: true });
	const externalFile = join(dirs.leases, "external-ledger.jsonl");
	await writeFile(externalFile, "", "utf8");
	await symlink(externalFile, join(inquiryDir, "experiment-ledger.jsonl"));
	await expect(pi.call("experiment_ledger_read", { action: "summary" }, ctx)).rejects.toThrow(/symlink/iu);
});
