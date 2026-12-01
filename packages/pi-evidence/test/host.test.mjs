import assert from "node:assert/strict";
import test from "node:test";
import { evidenceHostLoader } from "../dist/host.mjs";

test("evidence host loader exposes read-only validation tools", async () => {
	const host = evidenceHostLoader.load();
	assert.equal(host.contractVersion, 1);
	assert.deepEqual(host.manifest.tools, ["evidence_validate_manifest", "evidence_verify_replay"]);
	const result = await host.tools.evidence_validate_manifest.execute({
		manifest: {
			version: 1,
			entries: [
				{
					artifactId: "artifact-1",
					versionId: "version-1",
					path: "results/output.txt",
					sha256: "a".repeat(64),
					bytes: 1,
				},
			],
		},
	});
	assert.equal(result.valid, true);
});

test("manifest validation reports a missing entries list as a readable error", async () => {
	const host = evidenceHostLoader.load();
	for (const manifest of [{ version: 1 }, { version: 1, entries: "results/output.txt" }, undefined]) {
		assert.throws(
			() => host.tools.evidence_validate_manifest.execute({ manifest }),
			/^Error: Artifact manifest requires an entries array$/,
		);
	}
});
