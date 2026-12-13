import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { writeJsonAtomicSync } from "@gyoungwe/node-runtime/fs-atomic";
import { type Static, Type } from "@gyoungwe/node-runtime/schema";
import {
	DATA_COMPUTE_NAMESPACE,
	type EventBusLike,
	LAB_TOOLS_SSH_ACTIVITY_TOPIC,
	type SshActivityEvent,
	type SshProbeSnapshot,
} from "./contracts.js";
import { approveRemoteCommand, type RemoteContextLike } from "./remote-policy.js";
import { buildSshArgs, runLocalSsh, type SshToolOptions } from "./ssh.js";
import { resolveAgentDir, resolveRegisteredHost, resolveSshHosts } from "./ssh-hosts.js";
import { parseSshProbeOutput, SSH_PROBE_REMOTE_COMMAND, sanitizeCommandPreview } from "./ssh-probe-parse.js";

const MAX_STATE_HOSTS = 32;
const MAX_RECENT_ACTIVITIES = 10;
const DEFAULT_PROBE_TIMEOUT_S = 20;
const MAX_PROBE_TIMEOUT_MS = 60_000;

export interface SshRecentActivity {
	kind: "exec" | "probe";
	status: "healthy" | "unreachable" | "error";
	commandPreview?: string;
	workdir?: string;
	exitCode: number | null;
	timedOut: boolean;
	observedAt: string;
}

export interface SshHostStateRecord {
	alias: string;
	host: string;
	port: number;
	username?: string;
	status: "healthy" | "unreachable" | "error";
	platform?: string;
	probe?: SshProbeSnapshot;
	lastActiveAt: string;
	lastCommandPreview?: string;
	recent: SshRecentActivity[];
}

export interface SshHostsStateFile {
	v: 1;
	hosts: Record<string, SshHostStateRecord>;
}

export function sshHostsStatePath(options?: { agentDir?: string; home?: string }): string {
	return join(
		options?.agentDir ?? resolveAgentDir(options?.home ?? homedir()),
		"pi-lab-tools",
		"ssh-hosts-state.json",
	);
}

const FORBIDDEN_HOST_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function readExistingState(filePath: string): SshHostsStateFile {
	const hosts: Record<string, SshHostStateRecord> = Object.create(null);
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const rec = parsed as Record<string, unknown>;
			if (rec.v === 1 && rec.hosts && typeof rec.hosts === "object" && !Array.isArray(rec.hosts)) {
				for (const [k, v] of Object.entries(rec.hosts as Record<string, unknown>)) {
					if (FORBIDDEN_HOST_KEYS.has(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
					hosts[k] = v as SshHostStateRecord;
				}
			}
		}
	} catch {
		// Missing or unreadable state file; start fresh.
	}
	return { v: 1, hosts };
}

function pruneHostsMap(hosts: Record<string, SshHostStateRecord>): Record<string, SshHostStateRecord> {
	const entries = Object.entries(hosts);
	if (entries.length <= MAX_STATE_HOSTS) return hosts;
	entries.sort(([, a], [, b]) => String(b?.lastActiveAt ?? "").localeCompare(String(a?.lastActiveAt ?? "")));
	const pruned: Record<string, SshHostStateRecord> = Object.create(null);
	for (const [k, v] of entries.slice(0, MAX_STATE_HOSTS)) {
		if (!FORBIDDEN_HOST_KEYS.has(k)) pruned[k] = v;
	}
	return pruned;
}

function buildUpdatedHostRecord(
	prev: SshHostStateRecord | undefined,
	event: SshActivityEvent,
	safePreview: string | undefined,
): SshHostStateRecord {
	const recentEntry: SshRecentActivity = {
		kind: event.kind,
		status: event.status,
		...(safePreview ? { commandPreview: safePreview } : {}),
		...(event.workdir ? { workdir: event.workdir } : {}),
		exitCode: event.exitCode,
		timedOut: event.timedOut,
		observedAt: event.observedAt,
	};
	const probe = event.probe ?? prev?.probe;
	const platform = event.probe?.platform ?? prev?.platform;
	const username = event.username ?? prev?.username;
	const lastCommandPreview = safePreview ?? prev?.lastCommandPreview;
	return {
		alias: event.alias,
		host: event.host,
		port: event.port,
		...(username ? { username } : {}),
		status: event.status,
		...(platform ? { platform } : {}),
		...(probe ? { probe } : {}),
		lastActiveAt: event.observedAt,
		...(lastCommandPreview ? { lastCommandPreview } : {}),
		recent: [recentEntry, ...(Array.isArray(prev?.recent) ? prev.recent : [])].slice(
			0,
			MAX_RECENT_ACTIVITIES,
		),
	};
}

/** Atomically persist SSH activity to `<agentDir>/pi-lab-tools/ssh-hosts-state.json` and emit the activity event. */
export function recordSshActivity(
	event: SshActivityEvent,
	options?: { events?: EventBusLike; agentDir?: string; home?: string },
): void {
	const safePreview = event.commandPreview ? sanitizeCommandPreview(event.commandPreview) : undefined;
	const normalized: SshActivityEvent = {
		...event,
		...(safePreview ? { commandPreview: safePreview } : {}),
		...(event.probe ? { probe: Object.freeze({ ...event.probe }) } : {}),
	};
	try {
		const filePath = sshHostsStatePath(options);
		const state = readExistingState(filePath);
		const rawKey = event.alias.trim().toLowerCase() || event.host.trim().toLowerCase();
		const key = rawKey && !FORBIDDEN_HOST_KEYS.has(rawKey) ? rawKey : `host:${rawKey}`;
		const prev = Object.hasOwn(state.hosts, key) ? state.hosts[key] : undefined;
		state.hosts[key] = buildUpdatedHostRecord(prev, normalized, safePreview);
		state.hosts = pruneHostsMap(state.hosts);
		writeJsonAtomicSync(filePath, state, { mkdir: true });
	} catch {
		// Best-effort persistence: never crash ssh/ssh_probe when state dir is read-only.
	}
	options?.events?.emit(LAB_TOOLS_SSH_ACTIVITY_TOPIC, Object.freeze(normalized));
}

const sshProbeParams = Type.Object({
	host: Type.String({
		minLength: 1,
		maxLength: 255,
		description: "SSH host or configured host alias to probe",
	}),
	username: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "Remote username" })),
	port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "SSH port (default 22)" })),
	keyPath: Type.Optional(
		Type.String({ maxLength: 4096, description: "Optional local private key under ~/.ssh" }),
	),
	timeoutSeconds: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 60, description: "Timeout in seconds (default 20)" }),
	),
});

export type SshProbeParams = Static<typeof sshProbeParams>;

export interface SshProbeToolDetails {
	v: 1;
	alias: string;
	host: string;
	destination: string;
	port: number;
	status: "healthy" | "unreachable" | "error";
	exitCode: number | null;
	timedOut: boolean;
	probe?: SshProbeSnapshot;
}

function formatBytes(bytes: number | undefined): string {
	if (bytes === undefined || !Number.isFinite(bytes)) return "unknown";
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

function formatProbeSummary(details: SshProbeToolDetails, stderr: string): string {
	const lines = [`Host: ${details.destination}:${details.port} (${details.status})`];
	const { probe } = details;
	if (!probe) {
		lines.push(`Exit code: ${details.exitCode ?? "unknown"}${details.timedOut ? " (timed out)" : ""}`);
		if (stderr.trim()) lines.push(`stderr: ${stderr.trim()}`);
		return lines.join("\n");
	}
	lines.push(`Platform: ${probe.platform}`);
	if (probe.hostname) lines.push(`Hostname: ${probe.hostname}`);
	if (probe.cpuCores !== undefined) lines.push(`CPU: ${probe.cpuCores} cores`);
	if (probe.memoryTotalBytes !== undefined) {
		const avail =
			probe.memoryAvailableBytes !== undefined
				? ` (${formatBytes(probe.memoryAvailableBytes)} available)`
				: "";
		lines.push(`Memory: ${formatBytes(probe.memoryTotalBytes)} total${avail}`);
	}
	if (probe.diskTotalBytes !== undefined || probe.diskUsedPercent !== undefined) {
		const pct = probe.diskUsedPercent !== undefined ? ` (${probe.diskUsedPercent}% used)` : "";
		const avail =
			probe.diskAvailableBytes !== undefined ? `, ${formatBytes(probe.diskAvailableBytes)} available` : "";
		lines.push(`Disk (/): ${formatBytes(probe.diskTotalBytes)} total${avail}${pct}`);
	}
	return lines.join("\n");
}

async function executeSshProbeTool(
	options: SshToolOptions,
	rawParams: SshProbeParams,
	signal: AbortSignal | undefined,
	ctx: unknown,
): Promise<AgentToolResult<SshProbeToolDetails>> {
	if (signal?.aborted) throw new Error("ssh_probe: operation aborted");
	const hostList = options.hosts
		? await options.hosts()
		: await resolveSshHosts(options.events, { agentDir: options.agentDir, home: options.home });
	const resolvedHost = resolveRegisteredHost(rawParams.host, hostList);
	const port = rawParams.port ?? 22;
	const { args, keyPath } = buildSshArgs(
		{
			host: resolvedHost,
			username: rawParams.username,
			port,
			keyPath: rawParams.keyPath,
			command: SSH_PROBE_REMOTE_COMMAND,
		},
		options.home,
	);
	const destination = rawParams.username ? `${rawParams.username}@${resolvedHost}` : resolvedHost;
	await approveRemoteCommand({
		tool: "ssh",
		host: destination,
		command: SSH_PROBE_REMOTE_COMMAND,
		ctx: ctx as RemoteContextLike | undefined,
		events: options.events,
		policy: options.policy,
		confirm: options.confirm,
		details: [
			"The agent wants to probe hardware and OS status on a remote host using OpenSSH.",
			`Host: ${destination}:${port}`,
			`Identity: ${keyPath ?? "OpenSSH default identity / agent"}`,
		],
	});
	const timeoutMs = Math.min(
		(rawParams.timeoutSeconds ?? DEFAULT_PROBE_TIMEOUT_S) * 1000,
		MAX_PROBE_TIMEOUT_MS,
	);
	const result = await (options.run ?? runLocalSsh)(args, { signal, timeoutMs });
	const observedAt = new Date().toISOString();
	const status: "healthy" | "unreachable" | "error" =
		result.exitCode === 255 || result.timedOut ? "unreachable" : result.exitCode === 0 ? "healthy" : "error";
	const probe =
		status !== "unreachable" && result.stdout.trim()
			? parseSshProbeOutput(result.stdout, observedAt)
			: undefined;
	const common = {
		alias: rawParams.host,
		host: resolvedHost,
		port,
		status,
		exitCode: result.exitCode,
		timedOut: result.timedOut,
		...(probe ? { probe } : {}),
	};
	recordSshActivity(
		{
			v: 1,
			...common,
			...(rawParams.username ? { username: rawParams.username } : {}),
			kind: "probe",
			observedAt,
		},
		{ events: options.events, agentDir: options.agentDir, home: options.home },
	);
	const details: SshProbeToolDetails = { v: 1, ...common, destination };
	return { content: [{ type: "text", text: formatProbeSummary(details, result.stderr) }], details };
}

export function makeSshProbeTool(
	options: SshToolOptions = {},
): ToolDefinition<typeof sshProbeParams, SshProbeToolDetails> {
	return {
		name: "ssh_probe",
		label: "SSH probe",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
		description:
			"Probe a remote SSH host's reachability, OS/arch, CPU cores, memory, and root disk usage via a single read-only OpenSSH command, and record the snapshot to local host state.（探测远程服务器资源状态）",
		promptSnippet: "ssh_probe({host, username?, port?, timeoutSeconds?})",
		parameters: sshProbeParams,
		execute: (_toolCallId, rawParams, signal, _onUpdate, ctx) =>
			executeSshProbeTool(options, rawParams, signal, ctx),
	};
}
