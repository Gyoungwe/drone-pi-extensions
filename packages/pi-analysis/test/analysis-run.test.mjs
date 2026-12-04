import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scientificFixture } from "./bulk-fixtures.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fullExt = await import(pathToFileURL(join(root, "dist/extension.mjs")).href);

const TMP_BASE = "/tmp/T780";
const VALID_TSV = [
	"feature_id\tbaseMean\tlog2FoldChange\tlfcSE\tstat\tpvalue\tpadj",
	"gene-a\t120.5\t2.1\t0.3\t7.0\t0.00001\t0.0001",
	"gene-b\t88.0\t-1.4\t0.4\t-3.5\t0.0005\t0.002",
	"gene-zero\t0\tNA\tNA\tNA\tNA\tNA",
].join("\n");

async function makeTempWorkspace(prefix) {
	await mkdir(TMP_BASE, { recursive: true });
	return mkdtemp(join(TMP_BASE, prefix));
}

function registerRunTool(availableTools = [], eventHandlers = new Map()) {
	const tools = new Map();
	fullExt.default({
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		getAllTools() {
			return availableTools.map((name) => ({ name }));
		},
		events: {
			on(topic, handler) {
				const list = eventHandlers.get(topic) ?? [];
				list.push(handler);
				eventHandlers.set(topic, list);
				return () => undefined;
			},
			emit(topic, payload) {
				for (const handler of eventHandlers.get(topic) ?? []) handler(payload);
			},
		},
	});
	return tools.get("analysis_run");
}

function baseParams(overrides = {}) {
	const { spec, evidence } = scientificFixture();
	return {
		adapter: "bulk-rnaseq@1.1.0",
		id: "de-run-01",
		question: "Compare treated vs control",
		assay: "bulk-rnaseq",
		mode: "inferential",
		spec,
		evidence,
		inputs: { countMatrix: "counts.tsv", sampleDesign: "design.tsv" },
		contrast: { conditionColumn: "condition", numerator: "treated", denominator: "control" },
		runDir: "runs/de-run-01",
		...overrides,
	};
}

test("analysis_run blocks immediately when readiness gates fail", async () => {
	let executed = false;
	const tool = registerRunTool(["discovery_execute_kernel", "evidence_capture"]);
	const res = await tool.execute(
		"run-blocked-readiness",
		baseParams({
			evidence: {
				method: { id: "DESeq2", version: "1.48.2" },
				groupColumn: "condition",
				biologicalUnitColumn: "unit",
				contrastResolved: true,
				referenceResolved: true,
			},
		}),
		undefined,
		undefined,
		{
			cwd: TMP_BASE,
			isProjectTrusted: () => true,
			tools: [{ name: "discovery_execute_kernel" }],
			executeTool: async () => {
				executed = true;
				return { isError: false, result: { content: [], details: {} } };
			},
		},
	);
	assert.equal(res.details.v, 1);
	assert.equal(res.details.status, "blocked");
	assert.equal(res.details.reason, "readiness-failed");
	assert.equal(res.details.assessment.ok, false);
	assert.equal(executed, false);
});

test("analysis_run blocks when project is not trusted", async () => {
	const tool = registerRunTool(["discovery_execute_kernel"]);
	const res = await tool.execute("run-untrusted", baseParams(), undefined, undefined, {
		cwd: TMP_BASE,
		isProjectTrusted: () => false,
		tools: [{ name: "discovery_execute_kernel" }],
		executeTool: async () => {
			throw new Error("should not execute");
		},
	});
	assert.equal(res.details.status, "blocked");
	assert.equal(res.details.reason, "untrusted-project");
});

test("analysis_run blocks with guidance when discovery_execute_kernel is unavailable", async () => {
	const workDir = await makeTempWorkspace("pi-analysis-nodisc-");
	try {
		const tool = registerRunTool([]);
		const res = await tool.execute("run-no-kernel", baseParams(), undefined, undefined, {
			cwd: workDir,
			isProjectTrusted: () => true,
			tools: [],
		});
		assert.equal(res.details.status, "blocked");
		assert.equal(res.details.reason, "discovery-kernel-unavailable");
		assert.equal(res.details.guidance.requiredTool, "discovery_execute_kernel");
		assert.equal(res.details.guidance.package, "@gyoungwe/pi-discovery");
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});

test("analysis_run executes via discovery_execute_kernel, validates differential-results.tsv, and calls evidence_capture", async () => {
	const workDir = await makeTempWorkspace("pi-analysis-e2e-");
	try {
		const tool = registerRunTool(["discovery_execute_kernel", "evidence_capture"]);
		const calls = [];
		const res = await tool.execute(
			"run-ok",
			baseParams({ environment: "sha256:deseq2-env" }),
			undefined,
			undefined,
			{
				cwd: workDir,
				isProjectTrusted: () => true,
				tools: [{ name: "discovery_execute_kernel" }, { name: "evidence_capture" }],
				executeTool: async (name, args) => {
					calls.push({ name, args });
					if (name === "discovery_execute_kernel") {
						assert.match(args.code, /DESeqDataSetFromMatrix/);
						assert.match(args.code, /differential-results\.tsv/);
						const outDir = join(workDir, "runs", "de-run-01");
						await mkdir(outDir, { recursive: true });
						await writeFile(join(outDir, "differential-results.tsv"), VALID_TSV, "utf8");
						return {
							isError: false,
							result: {
								content: [{ type: "text", text: "ok" }],
								details: { v: 1, requestId: "req-99", exitCode: 0, image: "sha256:deseq2-env" },
							},
						};
					}
					if (name === "evidence_capture") {
						assert.equal(args.analysisId, "de-run-01");
						assert.equal(args.outputs[0].path, "differential-results.tsv");
						return {
							isError: false,
							result: {
								content: [{ type: "text", text: "captured" }],
								details: {
									v: 1,
									manifestPath: join(workDir, "runs/de-run-01/evidence-manifest.json"),
									capsulePath: join(workDir, "runs/de-run-01/evidence-capsule.json"),
									checkpointId: "c".repeat(64),
								},
							},
						};
					}
					throw new Error(`unexpected tool: ${name}`);
				},
			},
		);
		assert.deepEqual(
			calls.map((c) => c.name),
			["discovery_execute_kernel", "evidence_capture"],
		);
		assert.equal(res.details.status, "completed");
		assert.equal(res.details.validation.passed, true);
		assert.equal(res.details.validation.rows, 3);
		assert.equal(res.details.validation.summary.significantRows, 2);
		assert.equal(res.details.validation.summary.upregulated, 1);
		assert.equal(res.details.validation.summary.downregulated, 1);
		assert.equal(res.details.evidence.status, "captured");
		assert.equal(res.details.evidence.via, "tool");
		assert.equal(res.details.methodology.workflow.id, "drone/deseq2-counts");
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});

test("analysis_run skips evidence cleanly when pi-evidence is not installed and blocks on missing columns or empty output", async () => {
	const workDir = await makeTempWorkspace("pi-analysis-val-");
	try {
		const tool = registerRunTool(["discovery_execute_kernel"]);
		const skippedRes = await tool.execute("run-skip-ev", baseParams(), undefined, undefined, {
			cwd: workDir,
			isProjectTrusted: () => true,
			tools: [{ name: "discovery_execute_kernel" }],
			executeTool: async () => {
				const outDir = join(workDir, "runs", "de-run-01");
				await mkdir(outDir, { recursive: true });
				await writeFile(join(outDir, "differential-results.tsv"), VALID_TSV, "utf8");
				return { isError: false, result: { content: [], details: { v: 1, exitCode: 0 } } };
			},
		});
		assert.equal(skippedRes.details.status, "completed");
		assert.equal(skippedRes.details.evidence.status, "skipped");

		const badColRes = await tool.execute(
			"run-bad-cols",
			baseParams({ runDir: "runs/bad-cols" }),
			undefined,
			undefined,
			{
				cwd: workDir,
				isProjectTrusted: () => true,
				tools: [{ name: "discovery_execute_kernel" }],
				executeTool: async () => {
					const outDir = join(workDir, "runs", "bad-cols");
					await mkdir(outDir, { recursive: true });
					await writeFile(
						join(outDir, "differential-results.tsv"),
						"feature_id\tlog2FoldChange\ngene1\t1.5\n",
						"utf8",
					);
					return { isError: false, result: { content: [], details: { v: 1, exitCode: 0 } } };
				},
			},
		);
		assert.equal(badColRes.details.status, "blocked");
		assert.equal(badColRes.details.reason, "output-validation-failed");
		assert.equal(badColRes.details.validation.passed, false);

		const emptyRes = await tool.execute(
			"run-empty",
			baseParams({ runDir: "runs/empty-out" }),
			undefined,
			undefined,
			{
				cwd: workDir,
				isProjectTrusted: () => true,
				tools: [{ name: "discovery_execute_kernel" }],
				executeTool: async () => {
					const outDir = join(workDir, "runs", "empty-out");
					await mkdir(outDir, { recursive: true });
					await writeFile(
						join(outDir, "differential-results.tsv"),
						"feature_id\tbaseMean\tlog2FoldChange\tlfcSE\tstat\tpvalue\tpadj\n",
						"utf8",
					);
					return { isError: false, result: { content: [], details: { v: 1, exitCode: 0 } } };
				},
			},
		);
		assert.equal(emptyRes.details.status, "blocked");
		assert.equal(emptyRes.details.reason, "output-validation-failed");
		assert.equal(emptyRes.details.validation.passed, false);
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});

test("analysis_run rejects R formula injection in conditionColumn and workspace-escaping input paths", async () => {
	const workDir = await makeTempWorkspace("pi-analysis-sec-");
	const outsideDir = await makeTempWorkspace("pi-analysis-out-");
	try {
		const outsideFile = join(outsideDir, "secret.tsv");
		await writeFile(outsideFile, "gene\ts1\nTP53\t10\n", "utf8");
		await symlink(outsideFile, join(workDir, "counts-link.tsv"));

		const tool = registerRunTool(["discovery_execute_kernel"]);
		const ctx = {
			cwd: workDir,
			isProjectTrusted: () => true,
			tools: [{ name: "discovery_execute_kernel" }],
			executeTool: async () => {
				throw new Error("should not reach kernel");
			},
		};

		await assert.rejects(
			() =>
				tool.execute(
					"inj-formula",
					baseParams({
						contrast: {
							conditionColumn: "condition + system('echo test')",
							numerator: "treated",
							denominator: "control",
						},
					}),
					undefined,
					undefined,
					ctx,
				),
			/simple column identifier/i,
		);
		await assert.rejects(
			() =>
				tool.execute(
					"trav-input",
					baseParams({ inputs: { countMatrix: "../../outside.tsv", sampleDesign: "design.tsv" } }),
					undefined,
					undefined,
					ctx,
				),
			/stay within the trusted project directory/i,
		);
		await assert.rejects(
			() =>
				tool.execute(
					"sym-input",
					baseParams({ inputs: { countMatrix: "counts-link.tsv", sampleDesign: "design.tsv" } }),
					undefined,
					undefined,
					ctx,
				),
			/symlink outside the trusted project directory/i,
		);
	} finally {
		await rm(workDir, { recursive: true, force: true });
		await rm(outsideDir, { recursive: true, force: true });
	}
});

test("analysis_run rejects tilde and URI input paths that R read.delim would expand", async () => {
	const workDir = await makeTempWorkspace("pi-analysis-uri-");
	try {
		const tool = registerRunTool(["discovery_execute_kernel"]);
		const ctx = {
			cwd: workDir,
			isProjectTrusted: () => true,
			tools: [{ name: "discovery_execute_kernel" }],
			executeTool: async () => {
				throw new Error("should not reach kernel");
			},
		};
		for (const badPath of ["~/secret.tsv", "file:///etc/passwd", "https://example.invalid/counts.tsv"]) {
			await assert.rejects(
				() =>
					tool.execute(
						"bad-input",
						baseParams({ inputs: { countMatrix: badPath, sampleDesign: "design.tsv" } }),
						undefined,
						undefined,
						ctx,
					),
				/local path within the trusted project directory/i,
			);
		}
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});
