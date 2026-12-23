import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { writeJsonAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { Type } from "@gyoungwe/node-runtime/schema";
import { redactSecrets } from "@gyoungwe/node-runtime/scrub-secrets";
import { DATA_COMPUTE_NAMESPACE, type SshHostEntry } from "../contracts.js";
import {
	approveRemoteCommand,
	type RemoteConfirmFn,
	type RemoteContextLike,
	type RemotePolicyFn,
} from "../remote-policy.js";
import { buildSshArgs, runLocalSsh, type SshRunner } from "../ssh.js";
import { type EventBusLike, resolveAgentDir, resolveRegisteredHost, resolveSshHosts } from "../ssh-hosts.js";
import { envsOnHost, loadRegistry, mergeDiscoveredEnvs, saveRegistry } from "./env-registry.js";
import {
	type BioEnvironment,
	formatEnvironment,
	parseRemoteProbe,
	probeLocal,
	remoteProbeScript,
} from "./environment.js";

export const PROBE_CACHE_TTL_MS = 30 * 60 * 1000;
const PROBE_CACHE_DIR = "pi-lab-tools";
const PROBE_CACHE_FILE = "host-probe-cache.json";

interface HostProbeCacheEntry {
	cachedAt: string;
	env: BioEnvironment;
}

interface HostProbeCache {
	version: 1;
	hosts: Record<string, HostProbeCacheEntry>;
}

export interface BioEnvironmentToolOptions {
	events?: EventBusLike;
	confirm?: RemoteConfirmFn;
	policy?: RemotePolicyFn;
	hosts?: () => Promise<SshHostEntry[]>;
	run?: SshRunner;
	probe?: (cwd: string) => Promise<BioEnvironment>;
	agentDir?: string;
	home?: string;
	now?: () => number;
}

const bioEnvParams = Type.Object({
	host: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 255,
			description: "Registered SSH host alias or display name; omit for local",
		}),
	),
	refresh: Type.Optional(
		Type.Boolean({
			description: "Bypass the 30-minute host probe cache and force a fresh remote probe (default false)",
		}),
	),
});

async function assertSafeCachePath(agentDir: string): Promise<{ dir: string; file: string }> {
	const canonicalBase = await realpath(resolve(agentDir)).catch(() => resolve(agentDir));
	const dir = join(canonicalBase, PROBE_CACHE_DIR);
	const file = join(dir, PROBE_CACHE_FILE);
	for (const candidate of [dir, file]) {
		const info = await lstat(candidate).catch(() => null);
		if (info?.isSymbolicLink())
			throw new Error(`bio_environment: refusing to access symlinked cache path: ${candidate}`);
		if (info && !isPathWithin(await realpath(candidate), canonicalBase))
			throw new Error(`bio_environment: cache path escapes agentDir: ${candidate}`);
	}
	return { dir, file };
}

const FORBIDDEN_HOST_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidCachedEntry(value: unknown): value is HostProbeCacheEntry {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const rec = value as Partial<HostProbeCacheEntry>;
	if (typeof rec.cachedAt !== "string" || !Number.isFinite(Date.parse(rec.cachedAt))) return false;
	const env = rec.env as Partial<BioEnvironment> | undefined;
	return Boolean(
		env &&
			typeof env === "object" &&
			!Array.isArray(env) &&
			env.v === 1 &&
			env.where === "remote" &&
			env.tools &&
			typeof env.tools === "object" &&
			!Array.isArray(env.tools) &&
			Array.isArray(env.condaEnvs) &&
			Array.isArray(env.containers),
	);
}

async function readProbeCache(agentDir: string): Promise<HostProbeCache> {
	const { file } = await assertSafeCachePath(agentDir);
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as Partial<HostProbeCache>;
		if (raw.version === 1 && raw.hosts && typeof raw.hosts === "object" && !Array.isArray(raw.hosts)) {
			const hosts: Record<string, HostProbeCacheEntry> = {};
			for (const [key, entry] of Object.entries(raw.hosts)) {
				if (!FORBIDDEN_HOST_KEYS.has(key) && isValidCachedEntry(entry)) hosts[key] = entry;
			}
			return { version: 1, hosts };
		}
	} catch {
		// Cache does not exist or is unreadable.
	}
	return { version: 1, hosts: {} };
}

async function writeProbeCache(agentDir: string, cache: HostProbeCache): Promise<void> {
	const { file } = await assertSafeCachePath(agentDir);
	await writeJsonAtomic(file, cache, { mkdir: true, dirMode: 0o700, mode: 0o600, exactMode: true });
}

function withFastSshOptions(args: string[]): string[] {
	const sep = args.indexOf("--");
	if (sep === -1) return args;
	return [...args.slice(0, sep), "-o", "GSSAPIAuthentication=no", ...args.slice(sep)];
}

async function persistDiscoveredEnvs(agentDir: string, host: string, env: BioEnvironment, nowIso: string) {
	const registry = await loadRegistry(agentDir);
	if (env.discoveredEnvs?.length) {
		const platformLabel = env.platform ? `${env.platform.os} ${env.platform.arch}`.trim() : undefined;
		const merged = mergeDiscoveredEnvs(registry, host, env.discoveredEnvs, nowIso, platformLabel);
		if (merged.changed) {
			await saveRegistry(agentDir, merged.registry);
			return envsOnHost(merged.registry, host);
		}
	}
	return envsOnHost(registry, host);
}

async function executeRemoteProbe(
	options: BioEnvironmentToolOptions,
	agentDir: string,
	host: string,
	args: string[],
	refresh: boolean | undefined,
	signal: AbortSignal | undefined,
	currentMs: number,
): Promise<{ env: BioEnvironment; hostEnvs: Awaited<ReturnType<typeof persistDiscoveredEnvs>> }> {
	const cache = await readProbeCache(agentDir);
	const existing = Object.hasOwn(cache.hosts, host) ? cache.hosts[host] : undefined;
	if (!refresh && existing && currentMs - Date.parse(existing.cachedAt) < PROBE_CACHE_TTL_MS) {
		const cachedEnv: BioEnvironment = { ...existing.env, cachedAt: existing.cachedAt };
		return { env: cachedEnv, hostEnvs: envsOnHost(await loadRegistry(agentDir), host) };
	}
	const result = await (options.run ?? runLocalSsh)(withFastSshOptions(args), {
		signal,
		timeoutMs: 60_000,
	});
	if ((result.exitCode !== 0 || result.timedOut) && !result.stdout) {
		const errText = redactSecrets(result.stderr.slice(0, 400), undefined, "[redacted]", {
			highEntropy: false,
		});
		throw new Error(
			`bio_environment: probe on ${host} ${result.timedOut ? "timed out" : "failed"}: ${errText}`,
		);
	}
	const env = parseRemoteProbe(host, result.stdout);
	const nowIso = new Date(currentMs).toISOString();
	if (result.exitCode === 0 && !result.timedOut) {
		const latestCache = await readProbeCache(agentDir);
		latestCache.hosts[host] = { cachedAt: nowIso, env };
		await writeProbeCache(agentDir, latestCache);
	}
	return { env, hostEnvs: await persistDiscoveredEnvs(agentDir, host, env, nowIso) };
}

export function makeBioEnvironmentTool(
	options: BioEnvironmentToolOptions = {},
): ToolDefinition<typeof bioEnvParams, BioEnvironment> {
	const nowMs = () => options.now?.() ?? Date.now();
	const registered = async (agentDir: string, host: string) => envsOnHost(await loadRegistry(agentDir), host);

	return {
		name: "bio_environment",
		label: "Bioinformatics environment",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
		description:
			"Inspect where bioinformatics analyses can run: OS/arch/shell/WSL/GPU, installed tools with versions, conda/mamba/uv managers and env packages, container runtimes, CPUs/RAM/disk, and registered analysis environments. Omit host for local; pass a host alias to inspect over SSH (cached 30 min; pass refresh:true to force re-probe; subject to fail-closed remote approval).（检查生信分析环境与GPU硬件）",
		promptSnippet: "bio_environment({host?, refresh?})",
		parameters: bioEnvParams,
		execute: async (_id, input, signal, _update, ctx): Promise<AgentToolResult<BioEnvironment>> => {
			const cwd = (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
			const agentDir = options.agentDir ?? resolveAgentDir(options.home);
			if (!input.host) {
				const env = await (options.probe ?? probeLocal)(cwd);
				return {
					content: [{ type: "text", text: formatEnvironment(env, await registered(agentDir, "local")) }],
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
			const { env, hostEnvs } = await executeRemoteProbe(
				options,
				agentDir,
				host,
				args,
				input.refresh,
				signal,
				nowMs(),
			);
			return {
				content: [{ type: "text", text: formatEnvironment(env, hostEnvs) }],
				details: env,
			};
		},
	};
}
