#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkTypeScriptConsumer, withPackedInstall } from "../../../scripts/lib/package-smoke.mjs";

const homeRoot = await mkdtemp(join(tmpdir(), "pi-lab-tools-home-"));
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
			packageName: "@gyoungwe/pi-lab-tools",
			prefix: "pi-lab-tools-smoke-",
			env: isolatedEnv,
		},
		async ({ repoRoot, installRoot, packageDir, filename, packageJson, tools }) => {
			assert.equal(packageJson.dependencies, undefined);
			assert.deepEqual(tools.map((tool) => tool.definition.name).sort(), [
				"bio_db",
				"bio_env_registry",
				"bio_environment",
				"compute_route",
				"direct_job",
				"omics_fetch",
				"show_image",
				"ssh",
				"ssh_download",
				"ssh_hosts",
				"ssh_probe",
				"ssh_upload",
				"task_cancel",
				"task_list",
				"task_read",
				"task_start",
			]);
			const lib = await import(pathToFileURL(join(packageDir, "dist/lib.mjs")).href);
			assert.equal("default" in lib, false, "dist/lib.mjs must not export default");
			assert.equal(lib.LAB_TOOLS_SSH_HOSTS_TOPIC, "pi-lab-tools:ssh-hosts/v1");
			assert.equal(lib.LAB_TOOLS_SSH_ACTIVITY_TOPIC, "pi-lab-tools:ssh-activity/v1");
			assert.equal(lib.LAB_TOOLS_REMOTE_POLICY_TOPIC, "pi-lab-tools:remote-policy/v1");
			assert.equal(lib.RUN_ON_CUSTOM_TYPE, "drone-run-on-v1");
			const aliases = lib.readSshConfigAliases(
				"Host cluster-a *.internal\n  HostName 10.0.0.1\nHost gpu-box\n",
			);
			assert.deepEqual(
				aliases.map((item) => item.alias),
				["cluster-a", "gpu-box"],
			);

			await checkTypeScriptConsumer({
				installRoot,
				repoRoot,
				allowImportingTsExtensions: true,
				env: isolatedEnv,
				source: [
					'import { LAB_TOOLS_REMOTE_POLICY_TOPIC, LAB_TOOLS_SSH_ACTIVITY_TOPIC, LAB_TOOLS_SSH_HOSTS_TOPIC, RUN_ON_CUSTOM_TYPE, SSH_PROBE_REMOTE_COMMAND, parseSshProbeOutput, readSshConfigAliases, sanitizeCommandPreview, type ComputeRouteToolDetails, type RemoteCommandVerdict, type ShowImageDetails, type SshActivityEvent, type SshHostEntry, type SshProbeSnapshot } from "@gyoungwe/pi-lab-tools";',
					"export const check: [string, string, string, string, string, typeof parseSshProbeOutput, typeof readSshConfigAliases, typeof sanitizeCommandPreview, ShowImageDetails | undefined, ComputeRouteToolDetails | undefined, SshHostEntry | undefined, RemoteCommandVerdict | undefined, SshProbeSnapshot | undefined, SshActivityEvent | undefined] = [LAB_TOOLS_SSH_HOSTS_TOPIC, LAB_TOOLS_SSH_ACTIVITY_TOPIC, LAB_TOOLS_REMOTE_POLICY_TOPIC, RUN_ON_CUSTOM_TYPE, SSH_PROBE_REMOTE_COMMAND, parseSshProbeOutput, readSshConfigAliases, sanitizeCommandPreview, undefined, undefined, undefined, undefined, undefined, undefined];",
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
