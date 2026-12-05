import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateReproducibilityBundle } from "../dist/extension.mjs";
import {
	assessFigureSourceDataPairing,
	createAnalysisAdapterRegistry,
	createAnalysisContext,
	createAnalysisEvidencePlan,
} from "../dist/index.mjs";

test("T814a: registers all four bio domain adapters with readiness and review checks", () => {
	const registry = createAnalysisAdapterRegistry();
	const ids = registry.list().map((a) => a.identity.id);
	for (const expected of [
		"assembly",
		"bulk-rnaseq",
		"microbiome",
		"phylogenomics",
		"scrna-seq",
		"variant-calling",
	]) {
		assert.ok(ids.includes(expected), `missing adapter ${expected}`);
	}

	const cases = [
		{
			assay: "scrna-seq",
			alias: "spatial-transcriptomics",
			outputs: ["scrna/qc-summary.json", "scrna/markers.tsv", "figures/umap.pdf", "figures/source_data.tsv"],
			flags: { qcThresholdsResolved: true, batchStructureChecked: true },
			artifacts: [
				{ path: "scrna/qc-summary.json", text: '{"cells":12000}' },
				{ path: "scrna/markers.tsv", text: "gene\tlog2fc\nCD3D\t2.4\n" },
			],
		},
		{
			assay: "phylogenomics",
			alias: "synteny",
			outputs: ["phylo/tree.nwk", "phylo/alignment-qc.json"],
			flags: { outgroupResolved: true, orthologyValidated: true },
			artifacts: [
				{ path: "phylo/tree.nwk", text: "((A:0.1,B:0.1):0.2,C:0.3);" },
				{ path: "phylo/alignment-qc.json", text: '{"loci":420}' },
			],
		},
		{
			assay: "variant-calling",
			alias: "somatic-variants",
			outputs: ["variants/filtered.vcf", "variants/qc-metrics.json"],
			flags: { referenceBuildPinned: true, callingFiltersResolved: true },
			artifacts: [
				{ path: "variants/filtered.vcf", text: "##fileformat=VCFv4.2\n" },
				{ path: "variants/qc-metrics.json", text: '{"titv":2.1}' },
			],
		},
		{
			assay: "microbiome",
			alias: "virome",
			outputs: ["microbiome/taxonomy-table.tsv", "microbiome/qc-summary.json"],
			flags: { hostDepletionChecked: true, negativeControlReviewed: true },
			artifacts: [
				{ path: "microbiome/taxonomy-table.tsv", text: "taxon\tabundance\nBacteroides\t0.42\n" },
				{ path: "microbiome/qc-summary.json", text: '{"reads":500000}' },
			],
		},
	];

	for (const tc of cases) {
		const adapter = registry.resolve(tc.alias);
		assert.equal(adapter.identity.id, tc.assay);
		const ctx = createAnalysisContext({
			id: `run-${tc.assay}`,
			question: `Test ${tc.assay}`,
			assay: tc.assay,
			mode: "inferential",
			adapter: adapter.identity,
		});
		const readyPlan = adapter.buildPlan(
			ctx,
			{ dataDesign: { dataset: { files: [{ path: "input.dat" }] } }, outputs: tc.outputs },
			{ method: { id: "standard", version: "1.0.0" }, ...tc.flags },
		);
		assert.equal(readyPlan.assessment.ok, true, tc.assay);
		const checks = adapter.reviewResults(ctx, tc.artifacts);
		assert.ok(
			checks.every((c) => c.passed),
			`review failed for ${tc.assay}`,
		);

		const blockedPlan = adapter.buildPlan(
			ctx,
			{ dataDesign: { dataset: { files: [{ path: "input.dat" }] } }, outputs: ["only.txt"] },
			{ method: { id: "standard", version: "1.0.0" } },
		);
		assert.equal(blockedPlan.assessment.ok, false, tc.assay);
	}
});

test("T814a: enforces vector figure + source_data pairing in evidence plans", () => {
	const rasterOnly = assessFigureSourceDataPairing(["figures/volcano.png", "tables/de.tsv"]);
	assert.equal(rasterOnly.hasFigures, true);
	assert.equal(rasterOnly.hasVectorFigure, false);
	assert.equal(rasterOnly.hasSourceData, false);
	assert.equal(rasterOnly.passed, false);
	assert.equal(rasterOnly.issues.length, 2);

	const vectorAndSource = assessFigureSourceDataPairing([
		"figures/volcano.pdf",
		"figures/volcano.png",
		"figures/source_data.xlsx",
	]);
	assert.equal(vectorAndSource.passed, true);
	assert.equal(vectorAndSource.issues.length, 0);

	const registry = createAnalysisAdapterRegistry();
	const adapter = registry.resolve("scrna-seq");
	const ctx = createAnalysisContext({
		id: "sc-fig-1",
		question: "Check figure gate",
		assay: "scrna-seq",
		mode: "exploratory",
		adapter: adapter.identity,
	});
	const plan = adapter.buildPlan(
		ctx,
		{
			dataDesign: { dataset: { files: [{ path: "counts.h5ad" }] } },
			outputs: ["scrna/qc-summary.json", "scrna/markers.tsv", "figures/umap.png"],
		},
		{ method: { id: "scanpy", version: "1.10.0" }, qcThresholdsResolved: true, batchStructureChecked: true },
	);
	const evPlan = createAnalysisEvidencePlan(ctx, plan);
	assert.equal(evPlan.figureSourceData.passed, false);
	assert.ok(evPlan.readiness.warnings.some((w) => w.includes("editable vector")));
	assert.ok(evPlan.readiness.warnings.some((w) => w.includes("source data")));
});

test("T814a: generates atomic FAIR reproducibility bundle with NCBI SRA TSV and SHA-256 checksums", async () => {
	const dir = await mkdtemp(join(tmpdir(), "drone-fair-bundle-"));
	try {
		await mkdir(join(dir, "figures"), { recursive: true });
		await writeFile(join(dir, "figures", "fig1.svg"), "<svg></svg>\n", "utf8");
		const bundle = await generateReproducibilityBundle({
			resultsDir: dir,
			projectTitle: "Single-cell atlas",
			assay: "scrna-seq",
			bioProjectAccession: "PRJNA123456",
			codeRepositoryUrl: "https://github.com/example/sc-atlas",
			commands: ["python3 runs/scrna/pipeline.py --seed 42"],
			environmentLock: { python: "3.11.9", packages: { scanpy: "1.10.2" } },
			sraSamples: [
				{
					sampleName: "S1",
					libraryId: "L1",
					title: "PBMC 10x v3",
					libraryStrategy: "RNA-Seq",
					librarySource: "TRANSCRIPTOMIC SINGLE CELL",
					librarySelection: "cDNA",
					libraryLayout: "paired",
					platform: "ILLUMINA",
					instrumentModel: "Illumina NovaSeq 6000",
					designDescription: "10x Genomics Chromium 3' v3",
					filetype: "fastq",
					filename: "S1_R1.fastq.gz",
					filename2: "S1_R2.fastq.gz",
				},
			],
			artifactRelativePaths: ["figures/fig1.svg"],
			generatedAt: "2026-12-06T00:00:00.000Z",
		});

		const commands = await readFile(bundle.files.commandsSh, "utf8");
		assert.ok(commands.includes("python3 runs/scrna/pipeline.py --seed 42"));
		const lock = JSON.parse(await readFile(bundle.files.environmentLockJson, "utf8"));
		assert.equal(lock.v, 1);
		assert.equal(lock.packages.scanpy, "1.10.2");
		const sra = await readFile(bundle.files.ncbiSraMetadataTsv, "utf8");
		assert.ok(sra.includes("sample_name\tlibrary_ID\t"));
		assert.ok(sra.includes("PRJNA123456"));
		const avail = await readFile(bundle.files.availabilityStatementMd, "utf8");
		assert.ok(avail.includes("PRJNA123456"));
		assert.ok(avail.includes("https://github.com/example/sc-atlas"));
		const checksums = await readFile(bundle.files.checksumsSha256, "utf8");
		assert.ok(checksums.includes("figures/fig1.svg"));
		assert.ok(checksums.includes("reproducibility/commands.sh"));
		assert.match(bundle.checksums["figures/fig1.svg"], /^[0-9a-f]{64}$/u);

		await assert.rejects(
			generateReproducibilityBundle({
				resultsDir: dir,
				projectTitle: "Escape",
				assay: "scrna-seq",
				commands: [],
				environmentLock: {},
				artifactRelativePaths: ["../outside.txt"],
			}),
			/escapes results directory/iu,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("T814a security: blocks symlink escapes and strips header newline injection in commands.sh", async () => {
	const dir = await mkdtemp(join(tmpdir(), "drone-fair-sec-"));
	const outside = await mkdtemp(join(tmpdir(), "drone-fair-outside-"));
	const symDir = await mkdtemp(join(tmpdir(), "drone-fair-symdir-"));
	try {
		await mkdir(join(dir, "figures"), { recursive: true });
		await writeFile(join(outside, "secret.txt"), "secret\n", "utf8");
		await symlink(join(outside, "secret.txt"), join(dir, "figures", "leak.svg"));
		await assert.rejects(
			generateReproducibilityBundle({
				resultsDir: dir,
				projectTitle: "Symlink",
				assay: "scrna-seq",
				commands: [],
				environmentLock: {},
				artifactRelativePaths: ["figures/leak.svg"],
			}),
			/symlink|escapes/iu,
		);
		await symlink(outside, join(symDir, "reproducibility"));
		await assert.rejects(
			generateReproducibilityBundle({
				resultsDir: symDir,
				projectTitle: "Evil\nrm -rf /",
				assay: "scrna-seq",
				commands: [],
				environmentLock: {},
			}),
			/symlink/iu,
		);
		const safeBundle = await generateReproducibilityBundle({
			resultsDir: dir,
			projectTitle: "Safe\nrm -rf /",
			assay: "scrna-seq",
			commands: ["echo ok"],
			environmentLock: {},
		});
		const sh = await readFile(safeBundle.files.commandsSh, "utf8");
		assert.equal(sh.includes("\nrm -rf /"), false);
	} finally {
		await rm(dir, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
		await rm(symDir, { recursive: true, force: true });
	}
});
