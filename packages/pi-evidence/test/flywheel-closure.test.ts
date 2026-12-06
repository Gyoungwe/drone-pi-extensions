import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { EVIDENCE_CAPSULE_LIMIT } from "../src/artifacts.js";
import { sha256Hex } from "../src/digest.js";
import registerPiEvidenceCapture from "../src/extension.js";
import registerPiEvidence from "../src/index.readonly.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function loadTools(): Map<string, ToolDefinition> {
	const tools = new Map<string, ToolDefinition>();
	const api = {
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		events: { on: () => () => undefined },
	} as Partial<ExtensionAPI> as ExtensionAPI;
	registerPiEvidence(api);
	registerPiEvidenceCapture(api);
	return tools;
}

async function execTool(
	tools: Map<string, ToolDefinition>,
	name: string,
	params: Record<string, unknown>,
	cwd: string,
): Promise<Record<string, unknown>> {
	const tool = tools.get(name);
	if (!tool) throw new Error(`Missing tool: ${name}`);
	const res = await tool.execute("call-1", params, undefined, undefined, { cwd } as never);
	return (res as { details: Record<string, unknown> }).details;
}

function buildLargeCsv(): string {
	const csvRows = ["gene_id,log2fc,padj,comment"];
	for (let i = 0; i < 3000; i += 1) {
		csvRows.push(
			`GENE_${String(i).padStart(5, "0")},1.42,0.0012,payload_padding_for_large_single_line_capsule`,
		);
	}
	return `${csvRows.join("\n")}\n`;
}

async function setupFlywheelRun(tools: Map<string, ToolDefinition>, workDir: string, runRel: string) {
	const runDir = join(workDir, runRel);
	await mkdir(runDir, { recursive: true });
	const frozen = await execTool(
		tools,
		"evidence_freeze_plan",
		{
			runDir: runRel,
			plan: {
				studyId: "study-flywheel-01",
				hypothesisId: "hyp-01",
				groups: ["control", "treated"],
				sampleSizePerGroup: 6,
				statisticalTests: ["DESeq2 Wald test"],
				multipleTestingCorrection: "Benjamini-Hochberg",
				acceptanceCriteria: ["padj < 0.05", "|log2FC| >= 1"],
			},
		},
		workDir,
	);
	const csvContent = buildLargeCsv();
	expect(Buffer.byteLength(csvContent)).toBeGreaterThan(100_000);
	await writeFile(join(runDir, "differential-results.csv"), csvContent, "utf8");
	const executionReceipt = {
		jobId: "job-flywheel-01",
		command: "Rscript run_deseq2.R",
		args: ["--counts", "counts.csv"],
		toolVersion: "DESeq2@1.48.2",
		startedAt: "2026-12-06T10:00:00.000Z",
		finishedAt: "2026-12-06T10:01:12.000Z",
		exitCode: 0,
		environmentFingerprint: "container:sha256:flywheel-r44",
	};
	const captured = await execTool(
		tools,
		"evidence_capture",
		{
			analysisId: "flywheel-01",
			runDir: runRel,
			outputs: [{ path: "differential-results.csv", role: "output" }],
			executionReceipt,
			planSha256: frozen.planSha256,
		},
		workDir,
	);
	return { runDir, frozen, captured, executionReceipt };
}

async function verifyPathBasedReadonlyChecks(
	tools: Map<string, ToolDefinition>,
	workDir: string,
	runRel: string,
	runDir: string,
	frozen: Record<string, unknown>,
	captured: Record<string, unknown>,
) {
	const planCheck = await execTool(
		tools,
		"evidence_validate_analysis_plan",
		{ planPath: `${runRel}/analysis-plan.json`, expectedPlanSha256: frozen.planSha256 },
		workDir,
	);
	expect(planCheck.valid).toBe(true);
	expect(planCheck.planSha256).toBe(frozen.planSha256);
	expect(planCheck.fileSha256).toBe(sha256Hex(await readFile(join(runDir, "analysis-plan.json"))));

	const manifestCheck = await execTool(
		tools,
		"evidence_validate_manifest",
		{ manifestPath: `${runRel}/evidence-manifest.json` },
		workDir,
	);
	expect(manifestCheck.valid).toBe(true);
	expect(manifestCheck.diskVerified).toBe(true);
	expect(manifestCheck.diskMismatches).toEqual([]);

	const capsuleCheck = await execTool(
		tools,
		"evidence_validate_capsule",
		{ capsulePath: `${runRel}/evidence-capsule.json` },
		workDir,
	);
	expect(capsuleCheck.valid).toBe(true);
	expect(capsuleCheck.capsuleSha256).toBe(captured.capsuleSha256);
	expect(capsuleCheck.checkpointId).toBe(captured.checkpointId);
	expect(capsuleCheck.analysisId).toBe("flywheel-01");
	expect(capsuleCheck.fileCount).toBe(2);
	expect(capsuleCheck.blobCount).toBe(2);

	const replayCheck = await execTool(
		tools,
		"evidence_verify_replay",
		{ checkpointPath: `${runRel}/evidence-checkpoint.json`, replayDir: runRel },
		workDir,
	);
	expect(replayCheck.status).toBe("reproduced");
	expect(replayCheck.environmentMatched).toBe(true);
	expect(replayCheck.outputChecks).toEqual([{ path: "differential-results.csv", matched: true }]);

	const partialOutputsReplay = await execTool(
		tools,
		"evidence_verify_replay",
		{
			checkpointPath: `${runRel}/evidence-checkpoint.json`,
			replayDir: runRel,
			outputs: [{ path: "differential-results.csv" }],
		},
		workDir,
	);
	expect(partialOutputsReplay.status).toBe("reproduced");
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

it("closes freeze -> capture (with receipt & >100KB CSV) -> path-based readonly validation & replay", async () => {
	const workDir = await makeTempDir("pi-evidence-flywheel-");
	const runRel = "runs/flywheel-01";
	const tools = loadTools();
	const { runDir, frozen, captured, executionReceipt } = await setupFlywheelRun(tools, workDir, runRel);

	expect(typeof captured.checkpointPath).toBe("string");
	expect(typeof captured.executionReceiptPath).toBe("string");
	expect(typeof captured.capsuleSha256).toBe("string");

	const capsuleRaw = await readFile(String(captured.capsulePath), "utf8");
	expect(capsuleRaw.length).toBeGreaterThan(130_000);
	expect(captured.capsuleSha256).toBe(sha256Hex(capsuleRaw));
	expect(JSON.parse(await readFile(String(captured.checkpointPath), "utf8"))).toEqual(
		JSON.parse(capsuleRaw).checkpoint,
	);
	expect(JSON.parse(await readFile(String(captured.executionReceiptPath), "utf8"))).toEqual(executionReceipt);

	await verifyPathBasedReadonlyChecks(tools, workDir, runRel, runDir, frozen, captured);
});

it("detects 1-byte disk tampering and missing files in manifest validation and replay verification", async () => {
	const workDir = await makeTempDir("pi-evidence-tamper-");
	const runRel = "runs/tamper-01";
	const runDir = join(workDir, runRel);
	await mkdir(runDir, { recursive: true });
	const csvPath = join(runDir, "results.csv");
	await writeFile(csvPath, "id,val\na,1.0\n", "utf8");
	const tools = loadTools();
	await execTool(
		tools,
		"evidence_capture",
		{
			analysisId: "tamper-01",
			runDir: runRel,
			outputs: [{ path: "results.csv", role: "output" }],
			environmentFingerprint: "env-v1",
		},
		workDir,
	);

	await writeFile(csvPath, "id,val\na,2.0\n", "utf8");
	const manifestAfterTamper = await execTool(
		tools,
		"evidence_validate_manifest",
		{ manifestPath: `${runRel}/evidence-manifest.json` },
		workDir,
	);
	expect(manifestAfterTamper.valid).toBe(false);
	expect(manifestAfterTamper.diskVerified).toBe(false);
	const mismatches = manifestAfterTamper.diskMismatches as Array<{ path: string; actualSha256: string }>;
	expect(mismatches).toHaveLength(1);
	expect(mismatches[0]).toMatchObject({ path: "results.csv", actualSha256: sha256Hex("id,val\na,2.0\n") });

	const replayAfterTamper = await execTool(
		tools,
		"evidence_verify_replay",
		{ checkpointPath: `${runRel}/evidence-checkpoint.json`, replayDir: runRel },
		workDir,
	);
	expect(replayAfterTamper.status).toBe("failed");
	expect(replayAfterTamper.outputChecks).toEqual([{ path: "results.csv", matched: false }]);

	await rm(csvPath);
	const manifestAfterDelete = await execTool(
		tools,
		"evidence_validate_manifest",
		{ manifestPath: `${runRel}/evidence-manifest.json` },
		workDir,
	);
	expect(manifestAfterDelete.valid).toBe(false);
	expect((manifestAfterDelete.diskMismatches as Array<{ actualSha256: string }>)[0].actualSha256).toBe(
		"missing",
	);
});

it("rejects path traversal and symlink escapes without leaking external content", async () => {
	const workDir = await makeTempDir("pi-evidence-sec-work-");
	const outsideDir = await makeTempDir("pi-evidence-sec-out-");
	const secretToken = "TOP_SECRET_AUTH_TOKEN_DO_NOT_LEAK";
	const secretFile = join(outsideDir, "auth.json");
	await writeFile(secretFile, `{"token":"${secretToken}"}\n`, "utf8");
	await symlink(secretFile, join(workDir, "escape.json"));
	await symlink(outsideDir, join(workDir, "escape-dir"));
	const tools = loadTools();

	const cases: ReadonlyArray<readonly [string, string]> = [
		["evidence_validate_analysis_plan", "planPath"],
		["evidence_validate_manifest", "manifestPath"],
		["evidence_validate_capsule", "capsulePath"],
		["evidence_verify_replay", "checkpointPath"],
	];
	for (const [toolName, key] of cases) {
		await expect(execTool(tools, toolName, { [key]: "../auth.json" }, workDir)).rejects.toThrow(
			/must stay within/i,
		);
		const err = await execTool(tools, toolName, { [key]: "escape.json" }, workDir).catch((e: Error) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toMatch(/symlink outside|escapes trusted/i);
		expect((err as Error).message).not.toContain(secretToken);
	}
	await expect(
		execTool(
			tools,
			"evidence_validate_manifest",
			{ manifest: { version: 1, entries: [] }, runDir: "escape-dir" },
			workDir,
		),
	).rejects.toThrow(/symlink outside|resolved outside/i);

	// Symlinked analysis-plan.json inside runDir must be rejected by capture auto-discovery.
	const runRel = "runs/sec-plan";
	const runDir = join(workDir, runRel);
	await mkdir(runDir, { recursive: true });
	await writeFile(join(runDir, "out.csv"), "a,b\n1,2\n", "utf8");
	await symlink(secretFile, join(runDir, "analysis-plan.json"));
	const planErr = await execTool(
		tools,
		"evidence_capture",
		{ analysisId: "sec-plan", runDir: runRel, outputs: [{ path: "out.csv" }], planSha256: "a".repeat(64) },
		workDir,
	).catch((e: Error) => e);
	expect(planErr).toBeInstanceOf(Error);
	expect((planErr as Error).message).toMatch(/symlink outside|escapes trusted/i);
	expect((planErr as Error).message).not.toContain(secretToken);
});

it("rejects directories, FIFOs, and oversized (>64 MiB) files to prevent OOM or hangs", async () => {
	const workDir = await makeTempDir("pi-evidence-limits-");
	const subDir = join(workDir, "subdir");
	await mkdir(subDir, { recursive: true });
	const oversizedPath = join(workDir, "oversized-capsule.json");
	await writeFile(oversizedPath, "");
	await truncate(oversizedPath, EVIDENCE_CAPSULE_LIMIT + 1);
	const tools = loadTools();

	await expect(
		execTool(tools, "evidence_validate_capsule", { capsulePath: "subdir" }, workDir),
	).rejects.toThrow(/regular file/i);
	await expect(
		execTool(tools, "evidence_validate_capsule", { capsulePath: "oversized-capsule.json" }, workDir),
	).rejects.toThrow(/maximum allowed size/i);
	await expect(
		execTool(
			tools,
			"evidence_capture",
			{ analysisId: "oom-01", runDir: "runs/oom", outputs: [{ path: "oversized-capsule.json" }] },
			workDir,
		),
	).rejects.toThrow(/EVIDENCE_CAPSULE_LIMIT/i);

	if (process.platform !== "win32") {
		const fifoPath = join(workDir, "pipe.json");
		execFileSync("mkfifo", [fifoPath]);
		await expect(
			execTool(tools, "evidence_validate_capsule", { capsulePath: "pipe.json" }, workDir),
		).rejects.toThrow(/regular file/i);
	}
});

it("deduplicates executionReceipt when outputs already includes evidence-execution-receipt.json", async () => {
	const workDir = await makeTempDir("pi-evidence-dedup-");
	const runRel = "runs/dedup-01";
	const runDir = join(workDir, runRel);
	await mkdir(runDir, { recursive: true });
	await writeFile(join(runDir, "metrics.csv"), "k,v\nauc,0.95\n", "utf8");
	const tools = loadTools();

	const captured = await execTool(
		tools,
		"evidence_capture",
		{
			analysisId: "dedup-01",
			runDir: runRel,
			outputs: [
				{ path: "metrics.csv", role: "output" },
				{ path: "./evidence-execution-receipt.json", role: "environment" },
			],
			executionReceipt: {
				jobId: "job-dedup-1",
				command: "python eval.py",
				exitCode: 0,
				environmentFingerprint: "py312",
			},
		},
		workDir,
	);
	const manifest = captured.manifest as { entries: Array<{ path: string }> };
	expect(manifest.entries.map((entry) => entry.path)).toEqual([
		"evidence-execution-receipt.json",
		"metrics.csv",
	]);

	const manifestCheck = await execTool(
		tools,
		"evidence_validate_manifest",
		{ manifestPath: `${runRel}/evidence-manifest.json` },
		workDir,
	);
	expect(manifestCheck.valid).toBe(true);
	expect(manifestCheck.diskVerified).toBe(true);

	const capsuleCheck = await execTool(
		tools,
		"evidence_validate_capsule",
		{ capsulePath: `${runRel}/evidence-capsule.json` },
		workDir,
	);
	expect(capsuleCheck.valid).toBe(true);

	const replayCheck = await execTool(
		tools,
		"evidence_verify_replay",
		{ checkpointPath: `${runRel}/evidence-checkpoint.json`, replayDir: runRel },
		workDir,
	);
	expect(replayCheck.status).toBe("reproduced");
	expect(replayCheck.environmentMatched).toBe(true);
});
