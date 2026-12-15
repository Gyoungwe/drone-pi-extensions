import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scientificFixture } from "./bulk-fixtures.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fullExt = await import(pathToFileURL(join(root, "dist/extension.mjs")).href);

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.keys(value)
			.sort()
			.filter((k) => value[k] !== undefined)
			.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(value);
}

function makeFrozenPlan(inputDigests, methodId = "DESeq2") {
	const body = {
		format: "drone-frozen-analysis-plan",
		version: 1,
		studyId: "study-de-1",
		hypothesisId: "hyp-tp53",
		methodId,
		inputDigests,
		groups: ["control", "treated"],
		sampleSizePerGroup: { control: 3, treated: 3 },
		batchCovariates: [],
		controls: [],
		statisticalTests: ["DESeq2 Wald test"],
		multipleTestingCorrection: "Benjamini-Hochberg",
		acceptanceCriteria: ["padj < 0.05"],
	};
	return {
		...body,
		frozenAt: "2026-12-15T00:00:00.000Z",
		planSha256: sha256(`${canonicalJson(body)}\n`),
	};
}

function makeBaseParams(extra = {}) {
	const { spec, evidence } = scientificFixture();
	return {
		adapter: "bulk-rnaseq@1.1.0",
		id: "run-de-1",
		question: "Which genes change upon TP53 activation?",
		assay: "bulk-rnaseq",
		mode: "inferential",
		spec,
		evidence,
		inputs: {
			countMatrix: "data/counts.tsv",
			sampleDesign: "data/design.tsv",
		},
		contrast: {
			conditionColumn: "condition",
			numerator: "treated",
			denominator: "control",
		},
		runDir: "runs/exp-1",
		...extra,
	};
}

function createAnalysisTool(cwd) {
	const capturedPayloads = [];
	const tools = new Map();
	fullExt.default({
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		getAllTools: () => [{ name: "discovery_execute_kernel" }, { name: "evidence_capture" }],
		events: { emit: () => undefined },
	});
	const ctx = {
		cwd,
		isProjectTrusted: () => true,
		tools: [{ name: "discovery_execute_kernel" }, { name: "evidence_capture" }],
		executeTool: async (name, input) => {
			if (name === "discovery_execute_kernel") {
				await mkdir(join(cwd, "runs/exp-1"), { recursive: true });
				await writeFile(
					join(cwd, "runs/exp-1/differential-results.tsv"),
					"feature_id\tbaseMean\tlog2FoldChange\tlfcSE\tstat\tpvalue\tpadj\nTP53\t500\t2.5\t0.3\t8.3\t1e-8\t1e-6\n",
				);
				return { isError: false, result: { details: { sessionId: "k1", image: "bioc:3.18" } } };
			}
			if (name === "evidence_capture") {
				capturedPayloads.push(input);
				return { isError: false, result: { details: { checkpointId: "cp-1" } } };
			}
			return { isError: true, result: { content: [{ type: "text", text: "unknown tool" }] } };
		},
	};
	return { tool: tools.get("analysis_run"), ctx, capturedPayloads };
}

test("analysis_run preserves adapter analysisPlan and frozen plan binding when inputs and method match", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-analysis-freeze-"));
	try {
		await mkdir(join(cwd, "data"), { recursive: true });
		await mkdir(join(cwd, ".pi/plans"), { recursive: true });
		const counts = "gene\ts1\ts2\nTP53\t10\t20\n";
		const design = "sample\tcondition\tdonor\ns1\tcontrol\td1\n";
		await writeFile(join(cwd, "data/counts.tsv"), counts);
		await writeFile(join(cwd, "data/design.tsv"), design);

		const frozen = makeFrozenPlan({ countMatrix: sha256(counts), sampleDesign: sha256(design) }, "DESeq2");
		await writeFile(join(cwd, ".pi/plans/study-de-1-v1.analysis-plan.json"), JSON.stringify(frozen));

		const { tool, ctx, capturedPayloads } = createAnalysisTool(cwd);
		const out = await tool.execute(
			"run-1",
			makeBaseParams({
				frozenPlanPath: ".pi/plans/study-de-1-v1.analysis-plan.json",
				planSha256: frozen.planSha256,
				hypothesisId: "hyp-tp53",
			}),
			undefined,
			undefined,
			ctx,
		);
		assert.equal(out.details.status, "completed");
		assert.equal(out.details.executionMode, "preregistered");
		assert.equal(out.details.preregistered, true);
		assert.equal(capturedPayloads.length, 1);
		assert.equal(capturedPayloads[0].frozenPlanPath, ".pi/plans/study-de-1-v1.analysis-plan.json");
		assert.equal(capturedPayloads[0].planSha256, frozen.planSha256);
		assert.equal(capturedPayloads[0].hypothesisId, "hyp-tp53");
		assert.equal(capturedPayloads[0].analysisPlan.format, "drone-analysis-evidence-plan");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("analysis_run marks unbound and tampered runs as exploratory and never claims preregistration", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-analysis-exp-"));
	try {
		await mkdir(join(cwd, "data"), { recursive: true });
		await mkdir(join(cwd, ".pi/plans"), { recursive: true });
		await writeFile(join(cwd, "data/counts.tsv"), "gene\ts1\nTP53\t999\n");
		await writeFile(join(cwd, "data/design.tsv"), "sample\tcondition\ns1\tcontrol\n");

		const { tool, ctx, capturedPayloads } = createAnalysisTool(cwd);
		const unbound = await tool.execute("run-unbound", makeBaseParams(), undefined, undefined, ctx);
		assert.equal(unbound.details.executionMode, "exploratory");
		assert.equal(unbound.details.preregistered, false);
		assert.equal(unbound.details.exploratoryLabel, "探索性运行");
		assert.equal(unbound.details.methodology.inferentialClaimsAllowed, false);
		assert.equal(capturedPayloads[0].planSha256, undefined);

		const frozen = makeFrozenPlan({ countMatrix: sha256("original-counts") }, "DESeq2");
		await writeFile(join(cwd, ".pi/plans/plan.json"), JSON.stringify(frozen));
		const tampered = await tool.execute(
			"run-tampered",
			makeBaseParams({ frozenPlanPath: ".pi/plans/plan.json", planSha256: frozen.planSha256 }),
			undefined,
			undefined,
			ctx,
		);
		assert.equal(tampered.details.executionMode, "exploratory");
		assert.equal(tampered.details.preregistered, false);
		assert.equal(tampered.details.exploratoryLabel, "探索性运行");
		assert.equal(tampered.details.planBinding.reason, "input-digest-mismatch");
		assert.equal(capturedPayloads[1].planSha256, undefined);
		assert.equal(capturedPayloads[1].frozenPlanPath, undefined);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("analysis_run rejects path-keyed inputDigests swapped from original.tsv to actual.tsv and accepts matching normalized paths", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-analysis-path-bind-"));
	try {
		await mkdir(join(cwd, "data"), { recursive: true });
		await mkdir(join(cwd, ".pi/plans"), { recursive: true });
		const originalCounts = "gene\ts1\ts2\nTP53\t10\t20\n";
		const actualCounts = "gene\ts1\ts2\nTP53\t999\t888\n";
		const design = "sample\tcondition\tdonor\ns1\tcontrol\td1\n";
		await writeFile(join(cwd, "data/original.tsv"), originalCounts);
		await writeFile(join(cwd, "data/actual.tsv"), actualCounts);
		await writeFile(join(cwd, "data/design.tsv"), design);

		const planOriginal = makeFrozenPlan(
			{ "data/original.tsv": sha256(originalCounts), "data/design.tsv": sha256(design) },
			"DESeq2",
		);
		await writeFile(join(cwd, ".pi/plans/original.json"), JSON.stringify(planOriginal));

		const { tool, ctx, capturedPayloads } = createAnalysisTool(cwd);
		// Swap attack: plan locks data/original.tsv (untouched on disk), but run executes on data/actual.tsv.
		const swapped = await tool.execute(
			"run-swapped",
			makeBaseParams({
				inputs: { countMatrix: "data/actual.tsv", sampleDesign: "data/design.tsv" },
				frozenPlanPath: ".pi/plans/original.json",
				planSha256: planOriginal.planSha256,
			}),
			undefined,
			undefined,
			ctx,
		);
		assert.equal(swapped.details.executionMode, "exploratory");
		assert.equal(swapped.details.preregistered, false);
		assert.equal(swapped.details.planBinding.bound, false);
		assert.equal(swapped.details.planBinding.reason, "input-path-mismatch");
		assert.equal(capturedPayloads[0].planSha256, undefined);

		// Matching normalized path (./data/original.tsv vs data/original.tsv) binds cleanly as preregistered.
		const planNormalized = makeFrozenPlan(
			{ "./data/original.tsv": sha256(originalCounts), "data/design.tsv": sha256(design) },
			"DESeq2",
		);
		await writeFile(join(cwd, ".pi/plans/normalized.json"), JSON.stringify(planNormalized));
		const matched = await tool.execute(
			"run-matched",
			makeBaseParams({
				inputs: { countMatrix: "data/original.tsv", sampleDesign: "data/design.tsv" },
				frozenPlanPath: ".pi/plans/normalized.json",
				planSha256: planNormalized.planSha256,
			}),
			undefined,
			undefined,
			ctx,
		);
		assert.equal(matched.details.executionMode, "preregistered");
		assert.equal(matched.details.preregistered, true);
		assert.equal(matched.details.planBinding.bound, true);
		assert.equal(capturedPayloads[1].planSha256, planNormalized.planSha256);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
