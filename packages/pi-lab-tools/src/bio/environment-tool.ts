import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { DATA_COMPUTE_NAMESPACE, type SshHostEntry } from "../contracts.js";
import {
	approveRemoteCommand,
	type RemoteConfirmFn,
	type RemoteContextLike,
	type RemotePolicyFn,
} from "../remote-policy.js";
import { buildSshArgs, runLocalSsh, type SshRunner } from "../ssh.js";
import { type EventBusLike, resolveAgentDir, resolveRegisteredHost, resolveSshHosts } from "../ssh-hosts.js";
import { envsOnHost, loadRegistry } from "./env-registry.js";
import {
	type BioEnvironment,
	formatEnvironment,
	parseRemoteProbe,
	probeLocal,
	remoteProbeScript,
} from "./environment.js";

export interface BioEnvironmentToolOptions {
	events?: EventBusLike;
	confirm?: RemoteConfirmFn;
	policy?: RemotePolicyFn;
	hosts?: () => Promise<SshHostEntry[]>;
	run?: SshRunner;
	probe?: (cwd: string) => Promise<BioEnvironment>;
	agentDir?: string;
	home?: string;
}

const bioEnvParams = Type.Object({
	host: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 255,
			description: "Registered SSH host alias or display name; omit to inspect this machine",
		}),
	),
});

export function makeBioEnvironmentTool(
	options: BioEnvironmentToolOptions = {},
): ToolDefinition<typeof bioEnvParams, BioEnvironment> {
	const registered = async (host: string) => {
		const agentDir = options.agentDir ?? resolveAgentDir(options.home);
		return envsOnHost(await loadRegistry(agentDir), host);
	};

	return {
		name: "bio_environment",
		label: "Bioinformatics environment",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
		description:
			"Inspect where bioinformatics analyses can run: OS/arch/shell/WSL/GPU, installed tools with versions, conda/mamba/uv managers, container runtimes, CPUs/RAM/disk, and registered analysis environments. Omit host for local; pass a host alias to inspect over SSH (subject to fail-closed remote approval).（检查生信分析环境与GPU硬件）",
		promptSnippet: "bio_environment({host?})",
		parameters: bioEnvParams,
		execute: async (_id, input, signal, _update, ctx): Promise<AgentToolResult<BioEnvironment>> => {
			const cwd = (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
			if (!input.host) {
				const env = await (options.probe ?? probeLocal)(cwd);
				return {
					content: [{ type: "text", text: formatEnvironment(env, await registered("local")) }],
					details: env,
				};
			}
			const hostList = options.hosts
				? await options.hosts()
				: await resolveSshHosts(options.events, { agentDir: options.agentDir, home: options.home });
			const host = resolveRegisteredHost(input.host, hostList);
			const command = remoteProbeScript();
			const { args } = buildSshArgs({ host, command }, options.home);
			await approveRemoteCommand({
				tool: "bio_environment",
				host,
				command,
				ctx: ctx as RemoteContextLike | undefined,
				events: options.events,
				policy: options.policy,
				confirm: options.confirm,
				details: [
					"The agent wants to inspect the bioinformatics environment on a remote host.",
					`Host: ${host}`,
				],
			});
			const result = await (options.run ?? runLocalSsh)(args, { signal, timeoutMs: 60_000 });
			if (result.exitCode !== 0 && !result.stdout)
				throw new Error(`bio_environment: probe on ${host} failed: ${result.stderr.slice(0, 400)}`);
			const env = parseRemoteProbe(host, result.stdout);
			return {
				content: [{ type: "text", text: formatEnvironment(env, await registered(host)) }],
				details: env,
			};
		},
	};
}
