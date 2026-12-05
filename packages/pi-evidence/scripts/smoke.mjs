#!/usr/bin/env node
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { withPackedInstall } from "../../../scripts/lib/package-smoke.mjs";

await withPackedInstall(
	{
		packageRoot: resolve(import.meta.dirname, ".."),
		packageName: "@gyoungwe/pi-evidence",
		prefix: "drone-pi-evidence-smoke-",
	},
	async ({ filename, packageJson, tools: loaded }) => {
		assert.deepEqual(packageJson.dependencies ?? {}, {});
		const tools = new Map(loaded.map((tool) => [tool.definition.name, tool.definition]));
		assert.deepEqual(
			[...tools.keys()],
			[
				"evidence_capture",
				"evidence_freeze_plan",
				"evidence_validate_analysis_plan",
				"evidence_validate_manifest",
				"evidence_validate_capsule",
				"evidence_verify_replay",
			],
		);
		const result = await tools.get("evidence_validate_manifest").execute("smoke", {
			manifest: {
				version: 1,
				entries: [
					{
						artifactId: "smoke",
						versionId: "smoke-v1",
						path: "smoke.txt",
						bytes: 5,
						sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
						role: "input",
						parentVersionIds: [],
					},
				],
			},
		});
		assert.equal(result.details.valid, true);
		const planResult = await tools.get("evidence_validate_analysis_plan").execute("smoke-plan", {
			plan: {
				format: "drone-analysis-evidence-plan",
				version: 1,
				analysis: { id: "smoke", version: "analysis-contract-1" },
				adapter: { id: "assembly", version: "1.0.0" },
				adapterSnapshotSha256: "a".repeat(64),
				method: { id: "spades", version: "4.0.0" },
				requiredOutputs: ["assembly/contigs.fasta"],
				readiness: { ok: true, inferentialClaimsAllowed: false, gates: [], warnings: [] },
				execution: "host-required",
				evidence: "host-supplied",
			},
		});
		assert.equal(planResult.details.valid, true);
		console.log(
			JSON.stringify({
				package: "@gyoungwe/pi-evidence",
				tarball: filename,
				tools: [...tools.keys()],
				installed: true,
			}),
		);
	},
);
