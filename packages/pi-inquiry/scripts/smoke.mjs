#!/usr/bin/env node
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkTypeScriptConsumer, withPackedInstall } from "../../../scripts/lib/package-smoke.mjs";

await withPackedInstall(
	{
		packageRoot: resolve(import.meta.dirname, ".."),
		packageName: "@gyoungwe/pi-inquiry",
		prefix: "pi-inquiry-smoke-",
	},
	async ({ repoRoot, installRoot, packageDir, filename, packageJson, tools }) => {
		assert((await stat(join(packageDir, "dist/sql-wasm.wasm"))).isFile());
		assert.deepEqual(Object.keys(packageJson.dependencies).sort(), ["sql.js", "typebox"]);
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
