import { access, constants } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { DATA_COMPUTE_NAMESPACE, type EnvRecord, type EnvRegistry, type SshHostEntry } from "../contracts.js";
import {
	approveRemoteCommand,
	type RemoteConfirmFn,
	type RemoteContextLike,
	type RemotePolicyFn,
} from "../remote-policy.js";
import { buildSshArgs, runLocalSsh, type SshRunner } from "../ssh.js";
import { type EventBusLike, resolveAgentDir, resolveRegisteredHost, resolveSshHosts } from "../ssh-hosts.js";
import { type ProvisionConfirmFn, type ProvisionRunner, provisionIsolatedEnv } from "./env-provision.js";
import {
	applyVerification,
	envsOnHost,
	findReusable,
	formatRecord,
	loadRegistry,
	parseVerifyOutput,
	remoteVerifyScript,
	removeEnv,
	saveRegistry,
	upsertEnv,
	verifyArgv,
} from "./env-registry.js";
import { parseVersion } from "./environment.js";
import { onPath, runWithCode } from "./exec.js";
import { osName } from "./platform.js";

export interface EnvRegistryToolOptions {
	agentDir?: string;
	home?: string;
	events?: EventBusLike;
	confirm?: RemoteConfirmFn;
	policy?: RemotePolicyFn;
	hosts?: () => Promise<SshHostEntry[]>;
	run?: SshRunner;
	verifyLocal?: (argv: string[]) => Promise<{ code: number | null; output: string }>;
	runProvision?: ProvisionRunner;
	now?: () => string;
	platform?: () => string;
}

const envRegistryParams = Type.Object({
	action: Type.Union(
		[
			Type.Literal("list"),
			Type.Literal("find"),
			Type.Literal("record"),
			Type.Literal("verify"),
			Type.Literal("forget"),
			Type.Literal("provision"),
		],
		{
			description:
				"list: registered envs; find: envs covering tools; record: register/update an env; verify: re-check tools inside an env; forget: remove a stale entry; provision: create an isolated uv/micromamba env under ~/.drone/envs/<name>.",
		},
	),
	host: Type.Optional(
		Type.String({ minLength: 1, maxLength: 255, description: 'Registered SSH host alias; omit for "local"' }),
	),
	name: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9._-]{1,64}$", description: "Environment name" })),
	manager: Type.Optional(
		Type.Union(
			[
				Type.Literal("conda"),
				Type.Literal("mamba"),
				Type.Literal("micromamba"),
				Type.Literal("uv"),
				Type.Literal("venv"),
				Type.Literal("system"),
			],
			{ description: "Environment manager (conda, mamba, micromamba, uv, venv, system)" },
		),
	),
	prefix: Type.Optional(Type.String({ maxLength: 500, description: "Env prefix path when applicable" })),
	tools: Type.Optional(
		Type.Array(Type.String({ pattern: "^[A-Za-z0-9._+-]{1,40}$" }), {
			maxItems: 30,
			description: "Command-line tools to find or verify (e.g. mafft, iqtree2, python3)",
		}),
	),
	packages: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 60 })),
	channels: Type.Optional(
		Type.Array(Type.String({ maxLength: 64 }), {
			maxItems: 10,
			description: "Channels for micromamba provisioning (defaults to conda-forge, bioconda)",
		}),
	),
	pythonVersion: Type.Optional(
		Type.String({
			pattern: "^\\d+\\.\\d+(?:\\.\\d+)?$",
			description: "Python version for provision (e.g. 3.11)",
		}),
	),
	purpose: Type.Optional(Type.String({ maxLength: 200 })),
});

export interface EnvRegistryDetails {
	v: 1;
	envs: EnvRecord[];
	envDir?: string;
	interpreterPath?: string;
}

type EnvRegistryInput = Parameters<
	ToolDefinition<typeof envRegistryParams, EnvRegistryDetails>["execute"]
>[1];

async function resolveLocalExecutable(command: string): Promise<string | null> {
	if (!isAbsolute(command)) return onPath(command);
	try {
		await access(command, process.platform === "win32" ? constants.F_OK : constants.X_OK);
		return command;
	} catch {
		return null;
	}
}

async function verifyEnvTools(
	options: EnvRegistryToolOptions,
	record: EnvRecord,
	tools: string[],
	ctx: RemoteContextLike | undefined,
	signal?: AbortSignal,
): Promise<Record<string, string | null>> {
	const verifyLocal =
		options.verifyLocal ??
		(async (argv: string[]) => {
			const [command, ...args] = argv;
			const full = command ? await resolveLocalExecutable(command) : null;
			return full ? runWithCode(full, args, 60_000) : { code: null, output: `${command} not found` };
		});
	if (record.host === "local") {
		const observed: Record<string, string | null> = {};
		for (const tool of tools) {
			const { code, output } = await verifyLocal(verifyArgv(record, tool));
			observed[tool] = code === 0 ? parseVersion(output) : null;
		}
		return observed;
	}
	const command = remoteVerifyScript(record, tools);
	await approveRemoteCommand({
		tool: "bio_env_registry",
		host: record.host,
		command,
		ctx,
		events: options.events,
		policy: options.policy,
		confirm: options.confirm,
		details: [
			"The agent wants to verify tools inside a registered analysis environment on a remote host.",
			`Host: ${record.host}`,
		],
	});
	const { args } = buildSshArgs({ host: record.host, command }, options.home);
	const result = await (options.run ?? runLocalSsh)(args, { signal, timeoutMs: 120_000 });
	return parseVerifyOutput(result.stdout);
}

function registryReply(text: string, envs: EnvRecord[]): AgentToolResult<EnvRegistryDetails> {
	return { content: [{ type: "text", text }], details: { v: 1, envs } };
}

async function provisionRegistryEnv(
	options: EnvRegistryToolOptions,
	input: EnvRegistryInput,
	agentDir: string,
	host: string,
	name: string,
	ctx: RemoteContextLike | undefined,
	signal?: AbortSignal,
): Promise<AgentToolResult<EnvRegistryDetails>> {
	if (host !== "local") {
		throw new Error("bio_env_registry provision: isolated provisioning is only supported on local host");
	}
	const manager =
		input.manager === "micromamba" ? "micromamba" : input.manager === "uv" || !input.manager ? "uv" : null;
	if (!manager) {
		throw new Error(
			`bio_env_registry provision: manager must be "uv" or "micromamba", got "${input.manager}"`,
		);
	}
	const provisioned = await provisionIsolatedEnv(
		{
			envName: name,
			manager,
			pythonVersion: input.pythonVersion,
			packages: input.packages ?? [],
			channels: input.channels,
			purpose: input.purpose,
		},
		{
			agentDir,
			home: options.home,
			platform: options.platform,
			now: options.now,
			confirm: options.confirm as ProvisionConfirmFn | undefined,
			ctx,
			runProvision: options.runProvision,
			signal,
		},
	);
	return {
		content: [
			{
				type: "text",
				text: `Provisioned isolated ${provisioned.manager} env at ${provisioned.envDir}\nInterpreter: ${provisioned.interpreterPath}\n${formatRecord(provisioned.record)}`,
			},
		],
		details: {
			v: 1,
			envs: [provisioned.record],
			envDir: provisioned.envDir,
			interpreterPath: provisioned.interpreterPath,
		},
	};
}

async function mutateRegistry(
	options: EnvRegistryToolOptions,
	input: EnvRegistryInput,
	agentDir: string,
	host: string,
	registry: EnvRegistry,
	ctx: RemoteContextLike | undefined,
	signal?: AbortSignal,
): Promise<AgentToolResult<EnvRegistryDetails>> {
	const now = options.now ?? (() => new Date().toISOString());
	const platformLabel = `${osName(options.platform?.() ?? process.platform)} ${process.arch}`;
	const name = input.name;
	if (!name) throw new Error(`bio_env_registry ${input.action}: name is required`);
	const existing = registry.envs.find((e) => e.host === host && e.name === name);
	if (input.action === "provision") {
		return provisionRegistryEnv(options, input, agentDir, host, name, ctx, signal);
	}
	if (input.action === "forget") {
		await saveRegistry(agentDir, removeEnv(registry, host, name));
		return registryReply(`Forgot ${name} @ ${host} (the environment itself was not deleted).`, []);
	}
	if (input.action === "record") {
		let record: EnvRecord = {
			...(existing ?? {}),
			name,
			host,
			manager: input.manager ?? existing?.manager ?? "mamba",
			...(input.prefix ? { prefix: input.prefix } : {}),
			tools: existing?.tools ?? {},
			...(input.packages ? { packages: input.packages } : {}),
			...(input.purpose ? { purpose: input.purpose } : {}),
			platform: host === "local" ? platformLabel : (existing?.platform ?? "remote"),
			createdAt: existing?.createdAt ?? now(),
			status: existing?.status ?? "unverified",
		};
		const tools = input.tools ?? [];
		if (tools.length)
			record = applyVerification(record, await verifyEnvTools(options, record, tools, ctx, signal), now());
		await saveRegistry(agentDir, upsertEnv(registry, record));
		return registryReply(`Recorded:\n${formatRecord(record)}`, [record]);
	}
	if (!existing) throw new Error(`bio_env_registry verify: ${name} is not registered on ${host}`);
	const tools = input.tools?.length ? input.tools : Object.keys(existing.tools);
	if (!tools.length) throw new Error("bio_env_registry verify: pass tools to check");
	const updated = applyVerification(
		existing,
		await verifyEnvTools(options, existing, tools, ctx, signal),
		now(),
	);
	await saveRegistry(agentDir, upsertEnv(registry, updated));
	const missing = tools.filter((t) => !updated.tools[t]);
	return registryReply(
		`${formatRecord(updated)}${missing.length ? `\nMissing now: ${missing.join(", ")}` : ""}`,
		[updated],
	);
}

export function makeEnvRegistryTool(
	options: EnvRegistryToolOptions = {},
): ToolDefinition<typeof envRegistryParams, EnvRegistryDetails> {
	return {
		name: "bio_env_registry",
		label: "Analysis environment registry",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		description:
			"Manage analysis environments (conda, mamba, micromamba, uv, venv, system) across sessions, locally or on registered SSH hosts. Persists metadata in <agentDir>/pi-lab-tools/bio-envs.json.（管理Conda与生信软件环境）",
		promptSnippet:
			"bio_env_registry({action:list|find|record|verify|forget|provision, host?, name?, manager?, tools?, packages?, pythonVersion?, channels?})",
		parameters: envRegistryParams,
		execute: async (_id, input, signal, _update, ctx): Promise<AgentToolResult<EnvRegistryDetails>> => {
			const agentDir = options.agentDir ?? resolveAgentDir(options.home);
			let host = "local";
			if (input.host && input.host !== "local") {
				const hostList = options.hosts
					? await options.hosts()
					: await resolveSshHosts(options.events, { agentDir, home: options.home });
				host = resolveRegisteredHost(input.host, hostList);
			}
			const registry = await loadRegistry(agentDir);
			if (input.action === "list") {
				const envs = input.host ? envsOnHost(registry, host) : registry.envs;
				return registryReply(
					envs.length ? envs.map(formatRecord).join("\n") : "No analysis environments are registered yet.",
					envs,
				);
			}
			if (input.action === "find") {
				const tools = input.tools ?? [];
				const envs = findReusable(registry, host, tools);
				return registryReply(
					envs.length
						? `Reusable on ${host} (verify before use):\n${envs.map(formatRecord).join("\n")}`
						: `No registered env on ${host} has ${tools.join(", ") || "those tools"}.`,
					envs,
				);
			}
			return mutateRegistry(
				options,
				input,
				agentDir,
				host,
				registry,
				ctx as RemoteContextLike | undefined,
				signal,
			);
		},
	};
}
