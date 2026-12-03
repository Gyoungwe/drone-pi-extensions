#!/usr/bin/env node
// Clean-install the packed tarball: Pi loads both entries together without conflicts, the read-only
// entry registers only read-only tools, and a TypeScript consumer type-checks the published library.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { installPackedPlugins } from "../../../scripts/packed-plugins.mjs";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(packageRoot, "../..");
const temp = await mkdtemp(join(tmpdir(), "pi-discovery-smoke-"));
const installRoot = join(temp, "install");
try {
	await mkdir(installRoot);
	const packed = await execFileAsync(
		"npm",
		["pack", "--json", "--ignore-scripts", "--pack-destination", temp],
		{
			cwd: packageRoot,
			maxBuffer: 8 * 1024 * 1024,
		},
	);
	const metadata = JSON.parse(packed.stdout.trim())[0];
	assert(metadata?.filename?.endsWith(".tgz"), "npm pack did not produce a tarball");
	await installPackedPlugins(installRoot, [join(temp, metadata.filename)]);
	const packageDir = join(installRoot, "node_modules/@gyoungwe/pi-discovery");
	const { packageJson, tools } = await loadPiPackage(packageDir, installRoot);
	assert.deepEqual(packageJson.dependencies ?? {}, {});
	assert.deepEqual(tools.map((tool) => tool.definition.name).sort(), [
		"discovery_bind_workspace",
		"discovery_cancel_execution",
		"discovery_close_kernel",
		"discovery_create_kernel",
		"discovery_create_plan",
		"discovery_execute_kernel",
		"discovery_execution_environment",
		"discovery_execution_receipt",
		"discovery_list_kernels",
		"discovery_list_records",
		"discovery_reconcile_executions",
		"discovery_record_inquiry",
		"discovery_search_records",
		"discovery_status",
	]);
	// T731 review: the published `types` must resolve without the unpublished @gyoungwe/node-runtime.
	await writeFile(
		join(installRoot, "consumer.ts"),
		'import { DiscoveryService, rankExplorationCandidates, type DiscoveryHostServices } from "@gyoungwe/pi-discovery";\nexport const check: [typeof DiscoveryService, typeof rankExplorationCandidates, DiscoveryHostServices | undefined] = [DiscoveryService, rankExplorationCandidates, undefined];\n',
	);
	await writeFile(
		join(installRoot, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				target: "ES2022",
				module: "NodeNext",
				moduleResolution: "NodeNext",
				strict: true,
				noEmit: true,
				skipLibCheck: true,
				types: ["node"],
				typeRoots: [join(repoRoot, "node_modules/@types")],
			},
			files: ["consumer.ts"],
		}),
	);
	await execFileAsync(join(repoRoot, "node_modules/.bin/tsc"), ["-p", installRoot], { cwd: installRoot });
	console.log(
		JSON.stringify({
			package: packageJson.name,
			tarball: metadata.filename,
			tools: tools.length,
			types: "ok",
		}),
	);
} finally {
	await rm(temp, { recursive: true, force: true });
}
