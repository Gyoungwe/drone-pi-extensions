#!/usr/bin/env node
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { checkTypeScriptConsumer, withPackedInstall } from "../../../scripts/lib/package-smoke.mjs";

await withPackedInstall(
	{
		packageRoot: resolve(import.meta.dirname, ".."),
		packageName: "@gyoungwe/pi-discovery",
		prefix: "pi-discovery-smoke-",
	},
	async ({ repoRoot, installRoot, filename, packageJson, tools }) => {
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
			"discovery_export_script",
			"discovery_list_kernels",
			"discovery_list_records",
			"discovery_reconcile_executions",
			"discovery_record_inquiry",
			"discovery_search_records",
			"discovery_status",
		]);
		await checkTypeScriptConsumer({
			installRoot,
			repoRoot,
			source:
				'import { DiscoveryService, rankExplorationCandidates, type DiscoveryHostServices } from "@gyoungwe/pi-discovery";\nexport const check: [typeof DiscoveryService, typeof rankExplorationCandidates, DiscoveryHostServices | undefined] = [DiscoveryService, rankExplorationCandidates, undefined];\n',
		});
		console.log(
			JSON.stringify({ package: packageJson.name, tarball: filename, tools: tools.length, types: "ok" }),
		);
	},
);
