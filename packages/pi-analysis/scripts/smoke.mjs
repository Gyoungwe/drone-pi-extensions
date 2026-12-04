#!/usr/bin/env node

// Pack and install pi-analysis in a clean prefix, then load every installed
// pi.extensions entry through the real Pi resource loader. No model call or user state
// is used; the temporary directory is removed before the script exits.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { installPackedPlugins } from "../../../scripts/packed-plugins.mjs";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const temp = await mkdtemp(join(tmpdir(), "drone-pi-analysis-smoke-"));
const installRoot = join(temp, "install");
await mkdir(installRoot, { recursive: true });

try {
	const packOutput = await execFileAsync(
		"npm",
		["pack", "--json", "--ignore-scripts", "--pack-destination", temp],
		{ cwd: packageRoot, maxBuffer: 8 * 1024 * 1024 },
	);
	const metadata = JSON.parse(packOutput.stdout.trim())[0];
	assert(metadata?.filename?.endsWith(".tgz"), "npm pack did not produce a tarball");
	const tarball = join(temp, metadata.filename);
	await installPackedPlugins(installRoot, [tarball]);
	const packageDir = join(installRoot, "node_modules/@gyoungwe/pi-analysis");
	const { packageJson, tools } = await loadPiPackage(packageDir, installRoot);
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
		["assembly", "bulk-rnaseq"],
	);
	const listTool = tools.find((tool) => tool.definition.name === "analysis_list_adapters");
	const listed = await listTool.definition.execute("smoke", {});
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
} finally {
	await rm(temp, { recursive: true, force: true });
}
