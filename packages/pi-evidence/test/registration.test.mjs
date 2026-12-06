import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const library = await import(pathToFileURL(join(root, "dist/index.mjs")).href);
const extension = await import(pathToFileURL(join(root, "dist/index.readonly.mjs")).href);
const fullExtension = await import(pathToFileURL(join(root, "dist/extension.mjs")).href);
// The library entry registers nothing: it is not a Pi extension.
assert.equal(library.default, undefined);
const tools = new Map();
extension.default({
	registerTool(tool) {
		tools.set(tool.name, tool);
	},
});
assert.deepEqual([...tools.keys()], extension.EVIDENCE_TOOLS);
const fullTools = new Map();
fullExtension.default({
	registerTool(tool) {
		fullTools.set(tool.name, tool);
	},
	events: { on: () => () => undefined },
});
assert.deepEqual([...fullTools.keys()], fullExtension.EVIDENCE_CAPTURE_TOOLS);
assert.equal(fullTools.get("evidence_capture").annotations.readOnlyHint, false);
assert.equal(fullTools.get("evidence_capture").namespace.name, "domain.writing-review");
assert.equal(fullTools.get("evidence_capture").exposure, "deferred");
for (const tool of tools.values()) {
	assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} must be read-only`);
	assert.equal(tool.namespace.name, "domain.writing-review");
	assert.equal("drone" in tool, false);
}
assert.deepEqual(
	[...tools.values()].map((tool) => tool.exposure),
	["deferred", "deferred", "deferred", "deferred"],
);

const manifestResult = await tools.get("evidence_validate_manifest").execute("manifest", {
	manifest: {
		version: 1,
		entries: [
			{
				artifactId: "one",
				versionId: "one-v1",
				path: "input.txt",
				bytes: 5,
				sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
				role: "input",
				parentVersionIds: [],
			},
		],
	},
});
// README contract: the 0.x array-with-properties result is split without losing a field.
assert.deepEqual(Object.keys(manifestResult.details), [
	"v",
	"valid",
	"errors",
	"entries",
	"totalBytes",
	"verifications",
]);
assert.equal(manifestResult.details.v, 1);
assert.equal(manifestResult.details.valid, true);
assert.equal(manifestResult.details.verifications.length, 1);
assert.equal(JSON.parse(manifestResult.content[0].text).valid, true);
for (const manifest of [{ version: 1 }, { version: 1, entries: "results/output.txt" }, undefined])
	await assert.rejects(
		() => tools.get("evidence_validate_manifest").execute("missing", { manifest }),
		/^Error: Artifact manifest requires an entries array$/,
	);

const plan = {
	format: "drone-analysis-evidence-plan",
	version: 1,
	analysis: { id: "assembly-evidence", version: "analysis-contract-1" },
	adapter: { id: "assembly", version: "1.0.0" },
	adapterSnapshotSha256: "a".repeat(64),
	method: { id: "spades", version: "4.0.0" },
	requiredOutputs: ["assembly/contigs.fasta"],
	readiness: { ok: true, inferentialClaimsAllowed: false, gates: [], warnings: [] },
	execution: "host-required",
	evidence: "host-supplied",
};
const planResult = await tools.get("evidence_validate_analysis_plan").execute("plan", { plan });
assert.equal(planResult.details.valid, true);
assert.deepEqual(planResult.details.plan.requiredOutputs, ["assembly/contigs.fasta"]);
await assert.rejects(
	() =>
		tools.get("evidence_validate_analysis_plan").execute("unsafe", {
			plan: { ...plan, requiredOutputs: ["../private.json"] },
		}),
	/relative paths/,
);

for (const file of ["dist/index.mjs", "dist/index.readonly.mjs"]) {
	const dist = await readFile(join(root, file), "utf8");
	assert(!dist.includes("@drone/backend"));
	assert(!dist.includes("electron"));
	assert(!dist.includes("../../"));
	assert(!dist.includes("@gyoungwe/"));
	if (file === "dist/index.mjs") {
		assert(!dist.includes("node:fs"));
	} else {
		assert(!/\b(?:writeFile|writeFileSync|mkdir|unlink|rename)\b/.test(dist));
	}
}
console.log("pi-evidence registration and read-only boundary smoke passed");
