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
				return () => {};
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

		const plan = {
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
				analysisPlan: plan,
				disclosure: "restricted",
			},
			undefined,
			undefined,
			{ cwd: workDir },
		);

		assert.equal(captured.details.v, 1);
		assert.equal(captured.details.manifest.entries.length, 1);
		assert.equal(captured.details.manifest.entries[0].path, "differential-results.tsv");
		assert.equal(captured.details.manifest.entries[0].bytes, Buffer.byteLength(tsvContent));
		assert.equal(captured.details.manifest.entries[0].accessLevel, "restricted");
		assert.equal(captured.details.manifest.entries[0].producedByJobId, "req-42");
		assert.equal(captured.details.capsuleSummary.disclosure, "restricted");
		assert.equal(captured.details.capsuleSummary.fileCount, 1);

		const manifestDisk = JSON.parse(await readFile(captured.details.manifestPath, "utf8"));
		const capsuleRaw = await readFile(captured.details.capsulePath, "utf8");
		const capsuleDisk = JSON.parse(capsuleRaw);

		const manifestChecked = await tools
			.get("evidence_validate_manifest")
			.execute("val-m", { manifest: manifestDisk });
		assert.equal(manifestChecked.details.valid, true);
		assert.equal(manifestChecked.details.entries.length, 1);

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
					bytes: manifestDisk.entries[0].bytes,
					sha256: manifestDisk.entries[0].sha256,
				},
			],
		});
		assert.equal(replayChecked.details.status, "reproduced");
		assert.equal(replayChecked.details.environmentMatched, true);
		assert.equal(replayChecked.details.outputChecks[0].matched, true);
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
		const escapedLink = join(runDir, "escape.tsv");
		await symlink(secretFile, escapedLink);
		const subDir = join(runDir, "nested");
		await mkdir(subDir, { recursive: true });

		const { tools } = loadAllTools();
		const captureTool = tools.get("evidence_capture");

		await assert.rejects(
			() =>
				captureTool.execute(
					"trav-1",
					{
						analysisId: "sec-01",
						runDir: "runs/sec-01",
						outputs: [{ path: "../../../../etc/hosts" }],
					},
					undefined,
					undefined,
					{ cwd: workDir },
				),
			/escapes trusted workspace|does not exist/i,
		);

		await assert.rejects(
			() =>
				captureTool.execute(
					"trav-2",
					{
						analysisId: "sec-01",
						runDir: "../outside-run",
						outputs: [{ path: "x.tsv" }],
					},
					undefined,
					undefined,
					{ cwd: workDir },
				),
			/runDir must stay within/i,
		);

		await assert.rejects(
			() =>
				captureTool.execute(
					"sym-1",
					{
						analysisId: "sec-01",
						runDir: "runs/sec-01",
						outputs: [{ path: "escape.tsv" }],
					},
					undefined,
					undefined,
					{ cwd: workDir },
				),
			/escapes trusted workspace/i,
		);

		await assert.rejects(
			() =>
				captureTool.execute(
					"dir-1",
					{
						analysisId: "sec-01",
						runDir: "runs/sec-01",
						outputs: [{ path: "nested" }],
					},
					undefined,
					undefined,
					{ cwd: workDir },
				),
			/regular file/i,
		);

		await assert.rejects(
			() =>
				captureTool.execute(
					"missing-1",
					{
						analysisId: "sec-01",
						runDir: "runs/sec-01",
						outputs: [{ path: "does-not-exist.tsv" }],
					},
					undefined,
					undefined,
					{ cwd: workDir },
				),
			/does not exist/i,
		);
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
