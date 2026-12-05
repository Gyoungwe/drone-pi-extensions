#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkTypeScriptConsumer, withPackedInstall } from "../../../scripts/lib/package-smoke.mjs";

const homeRoot = await mkdtemp(join(tmpdir(), "pi-studio-home-"));
const isolatedAgentDir = join(homeRoot, ".pi", "agent");
await mkdir(isolatedAgentDir, { recursive: true });
const prevEnv = {
	HOME: process.env.HOME,
	USERPROFILE: process.env.USERPROFILE,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
};
process.env.HOME = homeRoot;
process.env.USERPROFILE = homeRoot;
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
const isolatedEnv = {
	...process.env,
	HOME: homeRoot,
	USERPROFILE: homeRoot,
	PI_CODING_AGENT_DIR: isolatedAgentDir,
};

try {
	await withPackedInstall(
		{
			packageRoot: resolve(import.meta.dirname, ".."),
			packageName: "@gyoungwe/pi-studio",
			prefix: "pi-studio-smoke-",
			env: isolatedEnv,
		},
		async ({ repoRoot, installRoot, packageDir, filename, packageJson, tools }) => {
			assert.equal(packageJson.dependencies, undefined);
			assert.deepEqual(tools.map((tool) => tool.definition.name).sort(), [
				"studio_check",
				"studio_distill_skill",
				"studio_import",
				"studio_verify",
			]);
			const lib = await import(pathToFileURL(join(packageDir, "dist/lib.mjs")).href);
			assert.equal("default" in lib, false, "dist/lib.mjs must not export default");
			assert.equal(lib.STUDIO_VERIFY_EXEC_TOPIC, "pi-studio:verify.exec/v1");
			assert.deepEqual(
				[...lib.STUDIO_TOOL_NAMES],
				["studio_check", "studio_distill_skill", "studio_import", "studio_verify"],
			);

			const checkResult = await lib.runStudioCheck({
				query: "use node-fetch to wrap a local script tool",
				cwd: homeRoot,
				packagesToCheck: ["rimraf", "uuid"],
			});
			assert.equal(checkResult.v, 1);
			assert.equal(checkResult.recommendedCarrier, "pi-extension");
			assert(checkResult.replacements.some((item) => item.packageName === "node-fetch"));
			assert(checkResult.replacements.some((item) => item.packageName === "rimraf"));

			const skillVerify = await lib.runStudioVerify({
				targetKind: "skill",
				path: join(packageDir, "skills", "studio-create"),
			});
			assert.equal(skillVerify.ok, true, JSON.stringify(skillVerify));

			await checkTypeScriptConsumer({
				installRoot,
				repoRoot,
				allowImportingTsExtensions: true,
				env: isolatedEnv,
				source: [
					'import { STUDIO_NAMESPACE, STUDIO_TOOL_NAMES, STUDIO_VERIFY_EXEC_TOPIC, findNativeReplacements, parseSkillDocument, runStudioCheck, runStudioImport, runStudioVerify, type StudioCheckDetails, type StudioImportDetails, type StudioVerifyDetails } from "@gyoungwe/pi-studio";',
					"export const check: [typeof STUDIO_NAMESPACE, typeof STUDIO_TOOL_NAMES, string, typeof findNativeReplacements, typeof parseSkillDocument, typeof runStudioCheck, typeof runStudioImport, typeof runStudioVerify, StudioCheckDetails | undefined, StudioImportDetails | undefined, StudioVerifyDetails | undefined] = [STUDIO_NAMESPACE, STUDIO_TOOL_NAMES, STUDIO_VERIFY_EXEC_TOPIC, findNativeReplacements, parseSkillDocument, runStudioCheck, runStudioImport, runStudioVerify, undefined, undefined, undefined];",
					"",
				].join("\n"),
			});
			console.log(
				JSON.stringify({ package: packageJson.name, tarball: filename, tools: tools.length, types: "ok" }),
			);
		},
	);
} finally {
	for (const [k, v] of Object.entries(prevEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	await rm(homeRoot, { recursive: true, force: true });
}
