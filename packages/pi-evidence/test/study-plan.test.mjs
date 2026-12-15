import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const library = await import(pathToFileURL(join(root, "dist/index.mjs")).href);
const readonlyExt = await import(pathToFileURL(join(root, "dist/index.readonly.mjs")).href);
const fullExt = await import(pathToFileURL(join(root, "dist/extension.mjs")).href);

function collectTools(register) {
	const tools = new Map();
	register({
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		events: { on: () => () => undefined },
	});
	return tools;
}

const samplePlan = {
	studyId: "study-rnaseq-2026",
	hypothesisId: "hyp-tp53-activation",
	groups: ["control", "treated"],
	sampleSizePerGroup: { control: 6, treated: 6 },
	powerEstimate: 0.85,
	batchCovariates: ["sequencing_lane", "donor_sex"],
	controls: ["vehicle_dmso", "spike_in_ercc"],
	statisticalTests: ["DESeq2 Wald test", "Wilcoxon sensitivity check"],
	multipleTestingCorrection: "Benjamini-Hochberg",
	acceptanceCriteria: ["padj < 0.05", "abs(log2FoldChange) >= 1.0"],
};

test("freezeBioStudyPlan produces deterministic SHA-256 independent of frozenAt and detects tampering", () => {
	const frozenA = library.freezeBioStudyPlan(samplePlan, "2026-12-06T00:00:00.000Z");
	const frozenB = library.freezeBioStudyPlan(
		{ ...samplePlan, sampleSizePerGroup: { treated: 6, control: 6 } },
		"2026-12-15T12:34:56.000Z",
	);
	assert.equal(frozenA.planSha256, frozenB.planSha256);
	assert.match(frozenA.planSha256, /^[a-f0-9]{64}$/);
	const validated = library.validateFrozenAnalysisPlan(frozenA, frozenA.planSha256);
	assert.equal(validated.planSha256, frozenA.planSha256);
	assert.throws(
		() => library.validateFrozenAnalysisPlan({ ...frozenA, multipleTestingCorrection: "none" }),
		/SHA-256 mismatch/,
	);
	assert.throws(
		() => library.validateFrozenAnalysisPlan(frozenA, "b".repeat(64)),
		/does not match expectedPlanSha256/,
	);
});

test("validateFrozenAnalysisPlan accepts untampered legacy v1 plans with frozenAt in digest and rejects tampering", () => {
	const legacyBody = {
		format: library.FROZEN_ANALYSIS_PLAN_FORMAT,
		version: library.FROZEN_ANALYSIS_PLAN_VERSION,
		studyId: samplePlan.studyId,
		hypothesisId: samplePlan.hypothesisId,
		methodId: "DESeq2",
		inputDigests: { countMatrix: "a".repeat(64) },
		groups: samplePlan.groups,
		sampleSizePerGroup: samplePlan.sampleSizePerGroup,
		powerEstimate: samplePlan.powerEstimate,
		batchCovariates: samplePlan.batchCovariates,
		controls: samplePlan.controls,
		statisticalTests: samplePlan.statisticalTests,
		multipleTestingCorrection: samplePlan.multipleTestingCorrection,
		acceptanceCriteria: samplePlan.acceptanceCriteria,
		frozenAt: "2026-12-01T08:00:00.000Z",
	};
	const legacySha = library.digestJson(legacyBody);
	const legacyPlan = { ...legacyBody, planSha256: legacySha };
	assert.notEqual(legacySha, library.computeStudyPlanSha256(legacyBody));

	const validated = library.validateFrozenAnalysisPlan(legacyPlan, legacySha);
	assert.equal(validated.planSha256, legacySha);
	assert.equal(validated.frozenAt, legacyBody.frozenAt);

	assert.throws(
		() => library.validateFrozenAnalysisPlan({ ...legacyPlan, hypothesisId: "hyp-tampered" }),
		/SHA-256 mismatch/,
	);
	assert.throws(
		() => library.validateFrozenAnalysisPlan({ ...legacyPlan, methodId: "edgeR" }),
		/SHA-256 mismatch/,
	);
	assert.throws(
		() =>
			library.validateFrozenAnalysisPlan({ ...legacyPlan, inputDigests: { countMatrix: "b".repeat(64) } }),
		/SHA-256 mismatch/,
	);
	assert.throws(
		() => library.validateFrozenAnalysisPlan({ ...legacyPlan, frozenAt: "2026-12-02T08:00:00.000Z" }),
		/SHA-256 mismatch/,
	);
	assert.throws(
		() => library.validateFrozenAnalysisPlan(legacyPlan, "c".repeat(64)),
		/does not match expectedPlanSha256/,
	);
});

test("evidence_freeze_plan mounts in domain.research-planning, matches preview digest, and refuses conflicting overwrite", async () => {
	const workdir = await mkdtemp(join(tmpdir(), "pi-evidence-freeze-plan-"));
	try {
		const freezeTool = collectTools(fullExt.default).get("evidence_freeze_plan");
		const validateTool = collectTools(readonlyExt.default).get("evidence_validate_analysis_plan");
		assert.equal(freezeTool.exposure, "deferred");
		assert.equal(freezeTool.namespace.name, "domain.research-planning");

		const previewRes = await freezeTool.execute(
			"preview-1",
			{ preview: true, plan: samplePlan },
			new AbortController().signal,
			() => undefined,
			{ cwd: workdir },
		);
		assert.equal(previewRes.details.preview, true);
		assert.equal(
			previewRes.details.planPath.endsWith(".pi/plans/study-rnaseq-2026-v1.analysis-plan.json"),
			true,
		);
		await assert.rejects(() => readFile(previewRes.details.planPath, "utf8"));

		const frozenDefaultRes = await freezeTool.execute(
			"freeze-default",
			{ plan: samplePlan },
			new AbortController().signal,
			() => undefined,
			{ cwd: workdir },
		);
		assert.equal(frozenDefaultRes.details.planSha256, previewRes.details.planSha256);
		await assert.rejects(
			() =>
				freezeTool.execute(
					"freeze-conflict",
					{ plan: { ...samplePlan, multipleTestingCorrection: "Bonferroni" } },
					new AbortController().signal,
					() => undefined,
					{ cwd: workdir },
				),
			/Refusing to overwrite existing frozen analysis plan/,
		);

		const frozenRes = await freezeTool.execute(
			"freeze-1",
			{ runDir: "runs/exp-1", plan: samplePlan },
			new AbortController().signal,
			() => undefined,
			{ cwd: workdir },
		);
		const { planPath, planSha256 } = frozenRes.details;
		assert.equal(planPath.endsWith("runs/exp-1/analysis-plan.json"), true);
		assert.equal(planSha256, previewRes.details.planSha256);
		const onDisk = JSON.parse(await readFile(planPath, "utf8"));
		assert.equal(onDisk.planSha256, planSha256);

		const checkRes = await validateTool.execute("validate-frozen", {
			plan: onDisk,
			expectedPlanSha256: planSha256,
		});
		assert.equal(checkRes.details.valid, true);
		assert.equal(checkRes.details.kind, "frozen-study-plan");
		await assert.rejects(
			() =>
				validateTool.execute("tampered", { plan: { ...onDisk, groups: ["control", "treated", "extra"] } }),
			/SHA-256 mismatch/,
		);
	} finally {
		await rm(workdir, { recursive: true, force: true });
	}
});

test("evidence_capture binds planSha256, hypothesisId, and literatureRefs and blocks mismatch", async () => {
	const workdir = await mkdtemp(join(tmpdir(), "pi-evidence-capture-plan-"));
	try {
		const fullTools = collectTools(fullExt.default);
		const frozenRes = await fullTools
			.get("evidence_freeze_plan")
			.execute(
				"freeze-2",
				{ runDir: "runs/exp-1", plan: samplePlan },
				new AbortController().signal,
				() => undefined,
				{
					cwd: workdir,
				},
			);
		const { planSha256, plan } = frozenRes.details;
		await writeFile(
			join(workdir, "runs/exp-1/de_results.csv"),
			"gene,log2FC,padj\nTP53,2.41,1.2e-6\n",
			"utf8",
		);
		const excerptHash = library.sha256Hex("TP53 upregulation drives apoptosis in treated cohort.");
		const captureRes = await fullTools.get("evidence_capture").execute(
			"capture-1",
			{
				analysisId: "exp-1",
				runDir: "runs/exp-1",
				outputs: [{ path: "de_results.csv", role: "output" }],
				planSha256,
				hypothesisId: plan.hypothesisId,
				literatureRefs: [
					{ doi: "10.1038/s41586-024-00001-x", excerptSha256: excerptHash, section: "Results" },
				],
			},
			new AbortController().signal,
			() => undefined,
			{ cwd: workdir },
		);
		assert.equal(captureRes.details.capsuleSummary.planSha256, planSha256);
		assert.equal(captureRes.details.capsuleSummary.hypothesisId, "hyp-tp53-activation");
		assert.equal(captureRes.details.capsuleSummary.literatureRefCount, 1);
		const capsule = JSON.parse(await readFile(captureRes.details.capsulePath, "utf8"));
		assert.equal(capsule.checkpoint.analysis.provenance.planSha256, planSha256);
		await assert.rejects(
			() =>
				fullTools.get("evidence_capture").execute(
					"capture-mismatch",
					{
						analysisId: "exp-1-bad",
						runDir: "runs/exp-1",
						outputs: [{ path: "de_results.csv", role: "output" }],
						planSha256: "f".repeat(64),
					},
					new AbortController().signal,
					() => undefined,
					{ cwd: workdir },
				),
			/does not match expectedPlanSha256/,
		);
	} finally {
		await rm(workdir, { recursive: true, force: true });
	}
});

test("evidence_freeze_plan blocks symlink escape and untrusted workspaces", async () => {
	const workdir = await mkdtemp(join(tmpdir(), "pi-evidence-sec-work-"));
	const outside = await mkdtemp(join(tmpdir(), "pi-evidence-sec-out-"));
	try {
		const fullTools = collectTools(fullExt.default);
		const freezeTool = fullTools.get("evidence_freeze_plan");

		await assert.rejects(
			() =>
				freezeTool.execute(
					"untrusted",
					{ runDir: "runs/exp-1", plan: samplePlan },
					new AbortController().signal,
					() => undefined,
					{ cwd: workdir, isProjectTrusted: () => false },
				),
			/trust this project/i,
		);

		await mkdir(join(workdir, "runs/exp-sym"), { recursive: true });
		await symlink(join(outside, "stolen.json"), join(workdir, "runs/exp-sym/analysis-plan.json"));
		await assert.rejects(
			() =>
				freezeTool.execute(
					"symlink-plan",
					{ runDir: "runs/exp-sym", plan: samplePlan },
					new AbortController().signal,
					() => undefined,
					{ cwd: workdir, isProjectTrusted: () => true },
				),
			/symlink|outside/i,
		);
	} finally {
		await rm(workdir, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	}
});
