#!/usr/bin/env node
// Clean-install the packed tarball: Pi loads both entries together without conflicts, the read-only
// entry registers only read-only tools, and a TypeScript consumer type-checks the published library.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { installPackedPlugins } from "../../../scripts/packed-plugins.mjs";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(packageRoot, "../..");
const temp = await mkdtemp(join(tmpdir(), "pi-inquiry-smoke-"));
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
	const packageDir = join(installRoot, "node_modules/@gyoungwe/pi-inquiry");
	assert((await stat(join(packageDir, "dist/sql-wasm.wasm"))).isFile());
	const { packageJson, tools } = await loadPiPackage(packageDir, installRoot);
	assert.deepEqual(Object.keys(packageJson.dependencies).sort(), ["sql.js", "typebox"]);
	assert.deepEqual(tools.map((tool) => tool.definition.name).sort(), [
		"inquiry_bind",
		"inquiry_decision",
		"inquiry_promote_run",
		"inquiry_read",
		"inquiry_record",
		"inquiry_recover",
		"inquiry_rerun",
	]);
	// T731 review: the published `types` must resolve without the unpublished @gyoungwe/node-runtime.
	await writeFile(
		join(installRoot, "consumer.ts"),
		'import { InquiryService, type QuestionRecord } from "@gyoungwe/pi-inquiry";\nexport const check: [typeof InquiryService, QuestionRecord | undefined] = [InquiryService, undefined];\n',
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
