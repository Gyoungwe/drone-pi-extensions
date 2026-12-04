#!/usr/bin/env node
// Clean-install the packed tarball: Pi loads both entries together without conflicts, the read-only
// entry registers only read-only tools, the library works without Pi, and a TypeScript consumer
// type-checks the published library.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { installPackedPlugins } from "../../../scripts/packed-plugins.mjs";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(packageRoot, "../..");
const temp = await mkdtemp(join(tmpdir(), "pi-core-smoke-"));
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
	const packageDir = join(installRoot, "node_modules/@gyoungwe/pi-core");
	assert((await stat(join(packageDir, "dist/pdf-worker.mjs"))).isFile());
	const { packageJson, tools } = await loadPiPackage(packageDir, installRoot);
	// typebox and pdf.js are bundled; Pi provides the rest as the peer.
	assert.equal(packageJson.dependencies, undefined);
	assert.deepEqual(tools.map((tool) => tool.definition.name).sort(), [
		"ask_user",
		"memory_save",
		"set_status",
		"task_evidence_restore",
		"task_plan",
		"task_reconcile",
		"task_status",
		"task_wait",
		"todo",
		"workbench_status",
	]);
	// The library runs in a plain Node process (Drone's main process), with no Pi session.
	const lib = await import(pathToFileURL(join(packageDir, "dist/lib.mjs")).href);
	const location = { layer: "project", projectPath: join(temp, "project") };
	const saved = lib.saveMemoryAsUser(location, { type: "user", name: "Smoke", body: "installed library" });
	assert.equal(lib.readMemory(location, saved.file).entry.author, "user");
	await writeFile(
		join(installRoot, "consumer.ts"),
		'import { listMemories, type MemoryChange, type MemoryEntryView } from "@gyoungwe/pi-core";\nexport const check: [typeof listMemories, MemoryChange | undefined, MemoryEntryView | undefined] = [listMemories, undefined, undefined];\n',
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
				allowImportingTsExtensions: true,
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
