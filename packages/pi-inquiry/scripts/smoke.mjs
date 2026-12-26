#!/usr/bin/env node
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkTypeScriptConsumer, withPackedInstall } from "../../../scripts/lib/package-smoke.mjs";

await withPackedInstall(
	{
		packageRoot: resolve(import.meta.dirname, ".."),
		packageName: "@gyoungwe/pi-inquiry",
		prefix: "pi-inquiry-smoke-",
	},
	async ({ repoRoot, installRoot, packageDir, filename, packageJson, tools }) => {
		const distEntries = await readdir(join(packageDir, "dist"));
		assert.deepEqual(
			distEntries.filter((entry) => entry.includes("sql-wasm") || entry === "SQLJS-LICENSE"),
			[],
		);
		assert.deepEqual(Object.keys(packageJson.dependencies ?? {}), []);
		assert.deepEqual(tools.map((tool) => tool.definition.name).sort(), [
			"experiment_ledger_read",
			"experiment_ledger_record",
			"inquiry_bind",
			"inquiry_decision",
			"inquiry_promote_run",
			"inquiry_read",
			"inquiry_record",
			"inquiry_recover",
			"inquiry_rerun",
			"provenance_graph_query",
			"provenance_graph_record",
			"research_ledger",
			"research_ledger_read",
		]);
		await checkTypeScriptConsumer({
			installRoot,
			repoRoot,
			source:
				'import { InquiryService, type QuestionRecord } from "@gyoungwe/pi-inquiry";\nexport const check: [typeof InquiryService, QuestionRecord | undefined] = [InquiryService, undefined];\n',
		});
		console.log(
			JSON.stringify({ package: packageJson.name, tarball: filename, tools: tools.length, types: "ok" }),
		);
	},
);
