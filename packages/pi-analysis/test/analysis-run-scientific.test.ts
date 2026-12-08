import { describe, expect, it } from "vitest";
import type { AnalysisScientificPlan } from "../src/analysis-contract.js";
import { executeAnalysisRun } from "../src/analysis-run.js";
import { buildBulkRnaseqScript, parseAnalysisRunParams } from "../src/analysis-run-helpers.js";
import { assessBulkRnaseqReadiness } from "../src/bulk-rnaseq.js";
import { DESIGN_COLUMN_PATTERN } from "../src/bulk-scientific-plan.js";
import { createAnalysisAdapterRegistry } from "../src/index.js";

function sampleParams(overrides: Record<string, unknown> = {}) {
	return parseAnalysisRunParams({
		id: "de-multi-01",
		question: "Compare treated vs control adjusting for batch",
		assay: "bulk-rnaseq",
		mode: "inferential",
		adapter: "bulk-rnaseq@1.1.0",
		spec: {
			dataDesign: {
				sampleSheet: { idColumn: "sample_id" },
				analysisPlan: { alpha: 0.05, covariates: ["batch"] },
			},
		},
		evidence: {},
		inputs: { countMatrix: "counts.tsv", sampleDesign: "design.tsv" },
		contrast: { conditionColumn: "condition", numerator: "treated", denominator: "control" },
		runDir: "runs/de-multi-01",
		...overrides,
	});
}

describe("pi-analysis script design formula and alignment (P1-14)", () => {
	it("uses the frozen multi-factor design formula and aligns counts columns to coldata rows", () => {
		const params = sampleParams();
		const plan: AnalysisScientificPlan = {
			schemaVersion: 1,
			kind: "bulk-rnaseq-deseq2-wald",
			sha256: "a".repeat(64),
			content: {
				formula: "~ batch + condition",
				groupColumn: "condition",
			},
		};

		const script = buildBulkRnaseqScript(params, "runs/de-multi-01", plan);
		expect(script).toContain('design_terms <- c("batch", "condition")');
		expect(script).toContain("coldata[[term]] <- factor(coldata[[term]])");
		expect(script).toContain(
			'as.formula(paste0("~ ", paste(paste0("`", design_terms, "`"), collapse = " + ")))',
		);
		expect(script).toContain('sample_col <- "sample_id"');
		expect(script).toContain("counts <- counts[, rownames(coldata), drop = FALSE]");
		expect(script).toContain("stop(");
	});

	it("falls back to single-factor condition formula when no covariates or plan are supplied", () => {
		const params = sampleParams({ spec: {} });
		const script = buildBulkRnaseqScript(params, "runs/de-single-01");
		expect(script).toContain('design_terms <- c("condition")');
		expect(script).toContain("counts <- counts[, rownames(coldata), drop = FALSE]");
	});

	it("rejects R formula injection in frozen plan formula and enforces unified column identifier regex", () => {
		expect(DESIGN_COLUMN_PATTERN.test("condition")).toBe(true);
		expect(DESIGN_COLUMN_PATTERN.test("batch_2")).toBe(true);
		expect(DESIGN_COLUMN_PATTERN.test("bad-name")).toBe(false);
		expect(DESIGN_COLUMN_PATTERN.test(".hidden")).toBe(false);

		expect(() =>
			sampleParams({
				contrast: { conditionColumn: "bad-name", numerator: "treated", denominator: "control" },
			}),
		).toThrow(/simple column identifier/i);

		const params = sampleParams();
		for (const badFormula of [
			"~ batch + system('id') + condition",
			"~ batch + `condition`",
			"~ batch + condition\nsystem('id')",
			"~ batch + $evil + condition",
			"~ batch + + condition",
		]) {
			const injectedPlan: AnalysisScientificPlan = {
				schemaVersion: 1,
				kind: "bulk-rnaseq-deseq2-wald",
				sha256: "a".repeat(64),
				content: { formula: badFormula, groupColumn: "condition" },
			};
			expect(() => buildBulkRnaseqScript(params, "runs/de-inj", injectedPlan), badFormula).toThrow(/design/i);
		}
	});

	it("preserves valid coldata rownames when counts has extra columns", () => {
		const params = sampleParams({ spec: {} });
		const script = buildBulkRnaseqScript(params, "runs/de-align");
		expect(script).toContain("!all(rownames(coldata) %in% colnames(counts))");
		expect(script).toContain("!anyDuplicated(first_col)");
	});
});

describe("pi-analysis readiness warnings and adapter routing (P1-14)", () => {
	it("emits a low statistical power warning when any group has n === 2 replicates", () => {
		const n2 = assessBulkRnaseqReadiness({
			mode: "inferential",
			contrastResolved: true,
			referenceResolved: true,
			biologicalReplicates: [
				{ group: "control", count: 2 },
				{ group: "treated", count: 2 },
			],
		});
		expect(n2.ok).toBe(true);
		expect(n2.inferentialClaimsAllowed).toBe(true);
		expect(n2.warnings.some((w) => /low statistical power/i.test(w) && w.includes("n=2"))).toBe(true);

		const n3 = assessBulkRnaseqReadiness({
			mode: "inferential",
			contrastResolved: true,
			referenceResolved: true,
			biologicalReplicates: [
				{ group: "control", count: 3 },
				{ group: "treated", count: 3 },
			],
		});
		expect(n3.ok).toBe(true);
		expect(n3.warnings).toHaveLength(0);
	});

	it("explains supported capabilities clearly when analysis_run receives a non-bulk-rnaseq domain adapter", async () => {
		const registry = createAnalysisAdapterRegistry();
		const result = await executeAnalysisRun(
			{} as never,
			registry,
			{
				id: "sc-01",
				question: "Cluster single-cell expression",
				assay: "scrna-seq",
				mode: "exploratory",
				adapter: "scrna-seq@1.0.0",
				spec: {},
				evidence: {},
				inputs: { countMatrix: "counts.tsv", sampleDesign: "design.tsv" },
				contrast: { conditionColumn: "condition", numerator: "treated", denominator: "control" },
				runDir: "runs/sc-01",
			},
			undefined,
			undefined,
		);
		expect(result.status).toBe("blocked");
		expect(result.reason).toBe("unsupported-adapter");
		expect(result.supportedRunAdapters).toEqual(["bulk-rnaseq@1.1.0"]);
		expect(String(result.message)).toContain("scrna-seq@1.0.0");
		expect(String(result.message)).toContain("analysis_assess_readiness");
	});
});
