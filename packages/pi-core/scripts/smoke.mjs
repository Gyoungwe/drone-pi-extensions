#!/usr/bin/env node
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkTypeScriptConsumer, withPackedInstall } from "../../../scripts/lib/package-smoke.mjs";

await withPackedInstall(
	{
		packageRoot: resolve(import.meta.dirname, ".."),
		packageName: "@gyoungwe/pi-core",
		prefix: "pi-core-smoke-",
	},
	async ({ temp, repoRoot, installRoot, packageDir, filename, packageJson, tools }) => {
		assert((await stat(join(packageDir, "dist/pdf-worker.mjs"))).isFile());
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
		const lib = await import(pathToFileURL(join(packageDir, "dist/lib.mjs")).href);
		const location = { layer: "project", projectPath: join(temp, "project") };
		const saved = lib.saveMemoryAsUser(location, { type: "user", name: "Smoke", body: "installed library" });
		assert.equal(lib.readMemory(location, saved.file).entry.author, "user");
		await checkTypeScriptConsumer({
			installRoot,
			repoRoot,
			allowImportingTsExtensions: true,
			source:
				'import { listMemories, type MemoryChange, type MemoryEntryView } from "@gyoungwe/pi-core";\nexport const check: [typeof listMemories, MemoryChange | undefined, MemoryEntryView | undefined] = [listMemories, undefined, undefined];\n',
		});
		console.log(
			JSON.stringify({ package: packageJson.name, tarball: filename, tools: tools.length, types: "ok" }),
		);
	},
);
