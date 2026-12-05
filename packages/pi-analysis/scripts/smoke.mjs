#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { withPackedInstall } from "../../../scripts/lib/package-smoke.mjs";

await withPackedInstall(
	{
		packageRoot: resolve(import.meta.dirname, ".."),
		packageName: "@gyoungwe/pi-analysis",
		prefix: "drone-pi-analysis-smoke-",
	},
	async ({ packageDir, packageJson, tools }) => {
		assert.equal(packageJson.name, "@gyoungwe/pi-analysis");
		assert.equal(packageJson.peerDependencies?.["@earendil-works/pi-coding-agent"], ">=1.1.0 <2.0.0");
		assert.deepEqual(packageJson.dependencies ?? {}, {});
		await readFile(join(packageDir, "dist/index.d.ts"), "utf8");
		const names = tools.map((tool) => tool.definition.name);
		assert.deepEqual(names, [
			"analysis_run",
			"analysis_list_adapters",
			"analysis_assess_readiness",
			"analysis_prepare_evidence",
		]);
		const library = await import(pathToFileURL(join(packageDir, packageJson.exports["."].import)).href);
		assert.deepEqual(
			library
				.createAnalysisAdapterRegistry()
				.list()
				.map((adapter) => adapter.identity.id),
			["assembly", "bulk-rnaseq", "microbiome", "phylogenomics", "scrna-seq", "variant-calling"],
		);
		const listed = await tools
			.find((tool) => tool.definition.name === "analysis_list_adapters")
			.definition.execute("smoke", {});
		assert.equal(listed.details.v, 1);
		console.log(
			JSON.stringify({
				package: packageJson.name,
				version: packageJson.version,
				installed: true,
				loaderDiscovered: true,
				tools: names,
			}),
		);
	},
);
