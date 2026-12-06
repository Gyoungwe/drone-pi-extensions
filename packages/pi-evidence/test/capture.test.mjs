import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const readonlyExt = await import(pathToFileURL(join(root, "dist/index.readonly.mjs")).href);
const fullExt = await import(pathToFileURL(join(root, "dist/extension.mjs")).href);

const TMP_BASE = "/tmp/T780";

async function makeTempWorkspace(prefix) {
	await mkdir(TMP_BASE, { recursive: true });
	return mkdtemp(join(TMP_BASE, prefix));
}

function loadAllTools() {
	const tools = new Map();
	const handlers = new Map();
	const api = {
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		events: {
			on(topic, handler) {
				const list = handlers.get(topic) ?? [];
				list.push(handler);
				handlers.set(topic, list);
				return () => undefined;
			},
			emit(topic, payload) {
				for (const handler of handlers.get(topic) ?? []) handler(payload);
			},
		},
	};
	readonlyExt.default(api);
	fullExt.default(api);
	return { tools, events: api.events };
}

const samplePlan = {
	format: "drone-analysis-evidence-plan",
	version: 1,
	analysis: { id: "de-01", version: "analysis-contract-1" },
	adapter: { id: "bulk-rnaseq", version: "1.1.0" },
	adapterSnapshotSha256: "a".repeat(64),
	method: { id: "DESeq2", version: "1.48.2" },
	requiredOutputs: ["differential-results.tsv"],
	readiness: { ok: true, inferentialClaimsAllowed: true, gates: [], warnings: [] },
	execution: "host-required",
	evidence: "host-supplied",
};

async function verifyCapturedArtifacts(tools, captured, tsvContent) {
	assert.equal(captured.details.v, 1);
	assert.equal(captured.details.manifest.entries.length, 2);
	const outputEntry = captured.details.manifest.entries.find((e) => e.path === "differential-results.tsv");
	const receiptEntry = captured.details.manifest.entries.find(
		(e) => e.path === "evidence-execution-receipt.json",
	);
	assert.ok(outputEntry);
	assert.ok(receiptEntry);
	assert.equal(outputEntry.bytes, Buffer.byteLength(tsvContent));
	assert.equal(outputEntry.accessLevel, "restricted");
	assert.equal(outputEntry.producedByJobId, "req-42");
	assert.equal(receiptEntry.role, "environment");
	assert.ok(captured.details.checkpointPath);
	assert.ok(captured.details.executionReceiptPath);
	assert.match(captured.details.capsuleSha256, /^[a-f0-9]{64}$/);
	assert.equal(captured.details.capsuleSummary.disclosure, "restricted");
	assert.equal(captured.details.capsuleSummary.fileCount, 2);

	const manifestDisk = JSON.parse(await readFile(captured.details.manifestPath, "utf8"));
	const checkpointDisk = JSON.parse(await readFile(captured.details.checkpointPath, "utf8"));
	const capsuleRaw = await readFile(captured.details.capsulePath, "utf8");
	const capsuleDisk = JSON.parse(capsuleRaw);
	assert.deepEqual(checkpointDisk, capsuleDisk.checkpoint);

	const manifestChecked = await tools
		.get("evidence_validate_manifest")
		.execute("val-m", { manifest: manifestDisk });
	assert.equal(manifestChecked.details.valid, true);
	assert.equal(manifestChecked.details.entries.length, 2);

	const capsuleChecked = await tools
		.get("evidence_validate_capsule")
		.execute("val-c", { serialized: capsuleRaw });
	assert.equal(capsuleChecked.details.valid, true);
	assert.equal(capsuleChecked.details.checkpointId, captured.details.checkpointId);
	assert.equal(capsuleChecked.details.analysisId, "de-01");

	const replayChecked = await tools.get("evidence_verify_replay").execute("val-r", {
		checkpoint: capsuleDisk.checkpoint,
		environmentFingerprint: "container:sha256:deseq2-image",
		outputs: [
			{
				path: "differential-results.tsv",
				bytes: outputEntry.bytes,
				sha256: outputEntry.sha256,
			},
		],
	});
	assert.equal(replayChecked.details.status, "reproduced");
	assert.equal(replayChecked.details.environmentMatched, true);
	assert.equal(replayChecked.details.outputChecks[0].matched, true);
}

test("evidence_capture writes manifest and capsule that pass validate_manifest, validate_capsule, and verify_replay", async () => {
	const workDir = await makeTempWorkspace("pi-evidence-capture-");
	try {
		const runDir = join(workDir, "runs", "de-01");
		await mkdir(runDir, { recursive: true });
		const tsvContent =
			"feature_id\tbaseMean\tlog2FoldChange\tlfcSE\tstat\tpvalue\tpadj\ngene1\t100\t1.5\t0.25\t6.0\t0.0001\t0.001\n";
		await writeFile(join(runDir, "differential-results.tsv"), tsvContent, "utf8");

		const { tools } = loadAllTools();
		const captureTool = tools.get("evidence_capture");
		assert.equal(captureTool.annotations.readOnlyHint, false);
		assert.equal(captureTool.namespace.name, "domain.writing-review");
		assert.equal(captureTool.exposure, "deferred");

		const captured = await captureTool.execute(
			"cap-1",
			{
				analysisId: "de-01",
				runDir: "runs/de-01",
				outputs: [
					{
						path: "differential-results.tsv",
						role: "output",
						mediaType: "text/tab-separated-values",
						label: "DESeq2 table",
					},
				],
				executionReceipt: { requestId: "req-42", image: "sha256:deseq2-image" },
				environmentFingerprint: "container:sha256:deseq2-image",
				analysisPlan: samplePlan,
				disclosure: "restricted",
			},
			undefined,
			undefined,
			{ cwd: workDir },
		);
		await verifyCapturedArtifacts(tools, captured, tsvContent);
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});

test("evidence_capture rejects path traversal, external symlinks, directories, and missing files", async () => {
	const workDir = await makeTempWorkspace("pi-evidence-sec-");
	const outsideDir = await makeTempWorkspace("pi-evidence-outside-");
	try {
		const runDir = join(workDir, "runs", "sec-01");
		await mkdir(runDir, { recursive: true });
		const secretFile = join(outsideDir, "secret.txt");
		await writeFile(secretFile, "top-secret", "utf8");
		await symlink(secretFile, join(runDir, "escape.tsv"));
		await mkdir(join(runDir, "nested"), { recursive: true });

		const captureTool = loadAllTools().tools.get("evidence_capture");
		const invalidCases = [
			["trav-1", "runs/sec-01", "../../../../etc/hosts", /escapes trusted workspace|does not exist/i],
			["trav-2", "../outside-run", "x.tsv", /runDir must stay within/i],
			["sym-1", "runs/sec-01", "escape.tsv", /escapes trusted workspace/i],
			["dir-1", "runs/sec-01", "nested", /regular file/i],
			["missing-1", "runs/sec-01", "does-not-exist.tsv", /does not exist/i],
		];
		for (const [id, relRunDir, outPath, pattern] of invalidCases) {
			await assert.rejects(
				() =>
					captureTool.execute(
						id,
						{ analysisId: "sec-01", runDir: relRunDir, outputs: [{ path: outPath }] },
						undefined,
						undefined,
						{ cwd: workDir },
					),
				pattern,
			);
		}
	} finally {
		await rm(workDir, { recursive: true, force: true });
		await rm(outsideDir, { recursive: true, force: true });
	}
});

test("pi-evidence:capture/v1 event bridge supports claim and async reply", async () => {
	const workDir = await makeTempWorkspace("pi-evidence-event-");
	try {
		const runDir = join(workDir, "runs", "ev-01");
		await mkdir(runDir, { recursive: true });
		await writeFile(join(runDir, "summary.tsv"), "a\tb\n1\t2\n", "utf8");

		const { events } = loadAllTools();
		let claimed = false;
		let replyPromise;
		events.emit("pi-evidence:capture/v1", {
			v: 1,
			cwd: workDir,
			input: {
				analysisId: "ev-01",
				runDir: "runs/ev-01",
				outputs: [{ path: "summary.tsv" }],
			},
			claim: () => {
				if (claimed) return false;
				claimed = true;
				return true;
			},
			reply: (promise) => {
				replyPromise = promise;
			},
		});
		assert.equal(claimed, true);
		assert.ok(replyPromise);
		const captured = await replyPromise;
		assert.equal(captured.manifest.entries[0].path, "summary.tsv");
		assert.equal(captured.capsuleSummary.analysisId, "ev-01");
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
});
