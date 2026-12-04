#!/usr/bin/env node
// Clean-install the packed tarball: Pi loads both entries together without conflicts, the read-only
// entry registers only read-only tools, the library works without Pi, and a TypeScript consumer
// type-checks the published library.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { installPackedPlugins } from "../../../scripts/packed-plugins.mjs";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(packageRoot, "../..");
const tempBase = "/tmp/T777";
await mkdir(tempBase, { recursive: true });
const temp = await mkdtemp(join(tempBase, "pi-lab-tools-smoke-"));
const isolatedHome = join(temp, "home");
const isolatedAgentDir = join(isolatedHome, ".pi", "agent");
const installRoot = join(temp, "install");
const isolatedEnv = {
	...process.env,
	HOME: isolatedHome,
	USERPROFILE: isolatedHome,
	PI_CODING_AGENT_DIR: isolatedAgentDir,
};

try {
	await mkdir(isolatedAgentDir, { recursive: true });
	await mkdir(installRoot, { recursive: true });
	process.env.HOME = isolatedHome;
	process.env.USERPROFILE = isolatedHome;
	process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;

	const packed = await execFileAsync(
		"npm",
		["pack", "--json", "--ignore-scripts", "--pack-destination", temp],
		{
			cwd: packageRoot,
			env: isolatedEnv,
			maxBuffer: 8 * 1024 * 1024,
		},
	);
	const metadata = JSON.parse(packed.stdout.trim())[0];
	assert(metadata?.filename?.endsWith(".tgz"), "npm pack did not produce a tarball");
	await installPackedPlugins(installRoot, [join(temp, metadata.filename)]);
	const packageDir = join(installRoot, "node_modules/@gyoungwe/pi-lab-tools");
	const { packageJson, tools } = await loadPiPackage(packageDir, installRoot);
	assert.equal(packageJson.dependencies, undefined);
	assert.deepEqual(tools.map((tool) => tool.definition.name).sort(), [
		"bio_db",
		"bio_env_registry",
		"bio_environment",
		"compute_route",
		"show_image",
		"ssh",
		"ssh_hosts",
	]);

	// The library runs in a plain Node process with no Pi session and no default export.
	const lib = await import(pathToFileURL(join(packageDir, "dist/lib.mjs")).href);
	assert.equal("default" in lib, false, "dist/lib.mjs must not export default");
	assert.equal(lib.LAB_TOOLS_SSH_HOSTS_TOPIC, "pi-lab-tools:ssh-hosts/v1");
	assert.equal(lib.LAB_TOOLS_REMOTE_POLICY_TOPIC, "pi-lab-tools:remote-policy/v1");
	assert.equal(lib.RUN_ON_CUSTOM_TYPE, "drone-run-on-v1");
	const aliases = lib.readSshConfigAliases("Host cluster-a *.internal\n  HostName 10.0.0.1\nHost gpu-box\n");
	assert.deepEqual(
		aliases.map((item) => item.alias),
		["cluster-a", "gpu-box"],
	);

	await writeFile(
		join(installRoot, "consumer.ts"),
		[
			"import {",
			"  LAB_TOOLS_REMOTE_POLICY_TOPIC,",
			"  LAB_TOOLS_SSH_HOSTS_TOPIC,",
			"  RUN_ON_CUSTOM_TYPE,",
			"  readSshConfigAliases,",
			"  type ComputeRouteToolDetails,",
			"  type RemoteCommandVerdict,",
			"  type ShowImageDetails,",
			"  type SshHostEntry,",
			'} from "@gyoungwe/pi-lab-tools";',
			"export const check: [",
			"  string,",
			"  string,",
			"  string,",
			"  typeof readSshConfigAliases,",
			"  ShowImageDetails | undefined,",
			"  ComputeRouteToolDetails | undefined,",
			"  SshHostEntry | undefined,",
			"  RemoteCommandVerdict | undefined,",
			"] = [",
			"  LAB_TOOLS_SSH_HOSTS_TOPIC,",
			"  LAB_TOOLS_REMOTE_POLICY_TOPIC,",
			"  RUN_ON_CUSTOM_TYPE,",
			"  readSshConfigAliases,",
			"  undefined,",
			"  undefined,",
			"  undefined,",
			"  undefined,",
			"];",
			"",
		].join("\n"),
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
	await execFileAsync(join(repoRoot, "node_modules/.bin/tsc"), ["-p", installRoot], {
		cwd: installRoot,
		env: isolatedEnv,
	});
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
