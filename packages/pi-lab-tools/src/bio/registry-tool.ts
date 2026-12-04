import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DATA_COMPUTE_NAMESPACE, type EnvRecord, type EnvRegistry, type SshHostEntry } from "../contracts.ts";
import {
	approveRemoteCommand,
	type RemoteConfirmFn,
	type RemoteContextLike,
	type RemotePolicyFn,
} from "../remote-policy.ts";
import { buildSshArgs, runLocalSsh, type SshRunner } from "../ssh.ts";
import { type EventBusLike, resolveAgentDir, resolveRegisteredHost, resolveSshHosts } from "../ssh-hosts.ts";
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
} from "./env-registry.ts";
import { parseVersion } from "./environment.ts";
import { onPath, runWithCode } from "./exec.ts";
import { osName } from "./platform.ts";

export interface EnvRegistryToolOptions {
	agentDir?: string;
	home?: string;
	events?: EventBusLike;
	confirm?: RemoteConfirmFn;
	policy?: RemotePolicyFn;
	hosts?: () => Promise<SshHostEntry[]>;
	run?: SshRunner;
	verifyLocal?: (argv: string[]) => Promise<{ code: number | null; output: string }>;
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
		],
		{
			description:
				"list: registered envs; find: envs covering tools; record: register/update an env; verify: re-check tools inside an env; forget: remove a stale entry.",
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
	packages: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: 60 })),
	purpose: Type.Optional(Type.String({ maxLength: 200 })),
});

export interface EnvRegistryDetails {
	v: 1;
	envs: EnvRecord[];
}

export function makeEnvRegistryTool(
	options: EnvRegistryToolOptions = {},
): ToolDefinition<typeof envRegistryParams, EnvRegistryDetails> {
	const now = options.now ?? (() => new Date().toISOString());
	const platformLabel = () => {
		const raw = options.platform?.() ?? process.platform;
		return `${osName(raw)} ${process.arch}`;
	};
	const verifyLocal =
		options.verifyLocal ??
		(async (argv: string[]) => {
			const [command, ...args] = argv;
			const full = command ? await onPath(command) : null;
			return full ? runWithCode(full, args, 60_000) : { code: null, output: `${command} not found` };
		});

	const verify = async (
		record: EnvRecord,
		tools: string[],
		ctx: RemoteContextLike | undefined,
		signal?: AbortSignal,
	) => {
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
	};

	return {
		name: "bio_env_registry",
		label: "Analysis environment registry",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		description:
			"Manage analysis environments (conda, mamba, micromamba, uv, venv, system) across sessions, locally or on registered SSH hosts. Persists metadata in <agentDir>/pi-lab-tools/bio-envs.json.",
		promptSnippet:
			"bio_env_registry({action:list|find|record|verify|forget, host?, name?, manager?, tools?})",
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
			let registry: EnvRegistry = await loadRegistry(agentDir);
			const reply = (text: string, envs: EnvRecord[]): AgentToolResult<EnvRegistryDetails> => ({
				content: [{ type: "text", text }],
				details: { v: 1, envs },
			});
			if (input.action === "list") {
				const envs = input.host ? envsOnHost(registry, host) : registry.envs;
				return reply(
					envs.length ? envs.map(formatRecord).join("\n") : "No analysis environments are registered yet.",
					envs,
				);
			}
			if (input.action === "find") {
				const tools = input.tools ?? [];
				const envs = findReusable(registry, host, tools);
				return reply(
					envs.length
						? `Reusable on ${host} (verify before use):\n${envs.map(formatRecord).join("\n")}`
						: `No registered env on ${host} has ${tools.join(", ") || "those tools"}.`,
					envs,
				);
			}
			const name = input.name;
			if (!name) throw new Error(`bio_env_registry ${input.action}: name is required`);
			const existing = registry.envs.find((e) => e.host === host && e.name === name);
			if (input.action === "forget") {
				registry = removeEnv(registry, host, name);
				await saveRegistry(agentDir, registry);
				return reply(`Forgot ${name} @ ${host} (the environment itself was not deleted).`, []);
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
					platform: host === "local" ? platformLabel() : (existing?.platform ?? "remote"),
					createdAt: existing?.createdAt ?? now(),
					status: existing?.status ?? "unverified",
				};
				const tools = input.tools ?? [];
				if (tools.length)
					record = applyVerification(
						record,
						await verify(record, tools, ctx as RemoteContextLike | undefined, signal),
						now(),
					);
				registry = upsertEnv(registry, record);
				await saveRegistry(agentDir, registry);
				return reply(`Recorded:\n${formatRecord(record)}`, [record]);
			}
			if (!existing) throw new Error(`bio_env_registry verify: ${name} is not registered on ${host}`);
			const tools = input.tools?.length ? input.tools : Object.keys(existing.tools);
			if (!tools.length) throw new Error("bio_env_registry verify: pass tools to check");
			const updated = applyVerification(
				existing,
				await verify(existing, tools, ctx as RemoteContextLike | undefined, signal),
				now(),
			);
			registry = upsertEnv(registry, updated);
			await saveRegistry(agentDir, registry);
			const missing = tools.filter((t) => !updated.tools[t]);
			return reply(
				`${formatRecord(updated)}${missing.length ? `\nMissing now: ${missing.join(", ")}` : ""}`,
				[updated],
			);
		},
	};
}
