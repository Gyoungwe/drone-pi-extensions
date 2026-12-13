import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { resolvePiAgentDir } from "@gyoungwe/node-runtime/pi-settings";
import { Type } from "@gyoungwe/node-runtime/schema";
import {
	DATA_COMPUTE_NAMESPACE,
	type EventBusLike,
	LAB_TOOLS_SSH_HOSTS_TOPIC,
	type SshHostEntry,
	type SshHostsRequest,
} from "./contracts.js";
import { parseHostsJson, readSshConfigAliases, resolveRegisteredHost } from "./ssh-config.js";

export type { EventBusLike };
export { parseHostsJson, readSshConfigAliases, resolveRegisteredHost };

export function resolveAgentDir(home?: string): string {
	if (process.env.PI_CODING_AGENT_DIR?.trim() || home === undefined) return resolvePiAgentDir();
	return join(home, ".pi", "agent");
}

interface PersistedHostProbe {
	platform?: string;
	cpuCores?: number;
	memoryTotalBytes?: number;
	diskUsedPercent?: number;
}

interface PersistedHostRecord {
	alias: string;
	host: string;
	port?: number;
	username?: string;
	status?: string;
	platform?: string;
	probe?: PersistedHostProbe;
	lastActiveAt?: string;
	lastCommandPreview?: string;
}

function parsePersistedStateHosts(raw: unknown): PersistedHostRecord[] {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
	const root = raw as Record<string, unknown>;
	if (root.v !== 1 || !root.hosts || typeof root.hosts !== "object" || Array.isArray(root.hosts)) return [];
	const out: PersistedHostRecord[] = [];
	for (const value of Object.values(root.hosts as Record<string, unknown>)) {
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const rec = value as Record<string, unknown>;
		const alias = typeof rec.alias === "string" ? rec.alias.trim() : "";
		const host = typeof rec.host === "string" ? rec.host.trim() : "";
		if (!alias && !host) continue;
		const probeRaw =
			rec.probe && typeof rec.probe === "object" && !Array.isArray(rec.probe)
				? (rec.probe as Record<string, unknown>)
				: undefined;
		const probe: PersistedHostProbe | undefined = probeRaw
			? {
					...(typeof probeRaw.platform === "string" && probeRaw.platform.trim()
						? { platform: probeRaw.platform.trim() }
						: {}),
					...(typeof probeRaw.cpuCores === "number" &&
					Number.isFinite(probeRaw.cpuCores) &&
					probeRaw.cpuCores > 0
						? { cpuCores: probeRaw.cpuCores }
						: {}),
					...(typeof probeRaw.memoryTotalBytes === "number" &&
					Number.isFinite(probeRaw.memoryTotalBytes) &&
					probeRaw.memoryTotalBytes > 0
						? { memoryTotalBytes: probeRaw.memoryTotalBytes }
						: {}),
					...(typeof probeRaw.diskUsedPercent === "number" &&
					Number.isFinite(probeRaw.diskUsedPercent) &&
					probeRaw.diskUsedPercent >= 0 &&
					probeRaw.diskUsedPercent <= 100
						? { diskUsedPercent: probeRaw.diskUsedPercent }
						: {}),
				}
			: undefined;
		out.push({
			alias: alias || host,
			host: host || alias,
			...(typeof rec.port === "number" && Number.isInteger(rec.port) && rec.port >= 1 && rec.port <= 65_535
				? { port: rec.port }
				: {}),
			...(typeof rec.username === "string" && rec.username.trim() ? { username: rec.username.trim() } : {}),
			...(typeof rec.status === "string" && rec.status.trim() ? { status: rec.status.trim() } : {}),
			...(typeof rec.platform === "string" && rec.platform.trim() ? { platform: rec.platform.trim() } : {}),
			...(probe ? { probe } : {}),
			...(typeof rec.lastActiveAt === "string" && rec.lastActiveAt.trim()
				? { lastActiveAt: rec.lastActiveAt.trim() }
				: {}),
			...(typeof rec.lastCommandPreview === "string" && rec.lastCommandPreview.trim()
				? { lastCommandPreview: rec.lastCommandPreview.trim() }
				: {}),
		});
	}
	return out;
}

function mergePersistedState(
	merged: SshHostEntry[],
	seen: Set<string>,
	records: readonly PersistedHostRecord[],
): void {
	for (const rec of records) {
		const aliasKey = rec.alias.toLowerCase();
		const hostKey = rec.host.toLowerCase();
		const existing = merged.find(
			(entry) =>
				entry.alias.toLowerCase() === aliasKey ||
				entry.alias.toLowerCase() === hostKey ||
				entry.displayName.trim().toLowerCase() === aliasKey ||
				entry.endpoint?.toLowerCase() === hostKey,
		);
		const platform = rec.platform ?? rec.probe?.platform;
		const enrichment: Partial<SshHostEntry> = {
			...(rec.host ? { endpoint: rec.host } : {}),
			...(rec.port !== undefined ? { port: rec.port } : {}),
			...(rec.username ? { user: rec.username } : {}),
			...(platform ? { platform } : {}),
			...(rec.status ? { status: rec.status } : {}),
			...(rec.probe?.cpuCores !== undefined ? { cpuCores: rec.probe.cpuCores } : {}),
			...(rec.probe?.memoryTotalBytes !== undefined ? { memoryTotalBytes: rec.probe.memoryTotalBytes } : {}),
			...(rec.probe?.diskUsedPercent !== undefined ? { diskUsedPercent: rec.probe.diskUsedPercent } : {}),
			...(rec.lastActiveAt ? { lastActiveAt: rec.lastActiveAt } : {}),
			...(rec.lastCommandPreview ? { lastCommandPreview: rec.lastCommandPreview } : {}),
		};
		if (existing) {
			Object.assign(existing, enrichment);
			continue;
		}
		if (seen.has(aliasKey)) continue;
		seen.add(aliasKey);
		merged.push({ alias: rec.alias, displayName: rec.alias, kind: "ssh-discovered", ...enrichment });
	}
}

/** Read-only fallback host discovery from `<agentDir>/drone/compute/hosts.json`, `~/.ssh/config`, and `<agentDir>/pi-lab-tools/ssh-hosts-state.json`. */
export async function readFallbackSshHosts(options?: {
	agentDir?: string;
	home?: string;
}): Promise<SshHostEntry[]> {
	const home = options?.home ?? homedir();
	const agentDir = options?.agentDir ?? resolveAgentDir(home);
	const merged: SshHostEntry[] = [];
	const seen = new Set<string>();
	const add = (entries: readonly SshHostEntry[]) => {
		for (const entry of entries) {
			const key = entry.alias.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push({ ...entry });
		}
	};

	for (const file of [
		join(agentDir, "drone", "compute", "hosts.json"),
		join(agentDir, "compute", "hosts.json"),
	]) {
		try {
			const raw = await readFile(file, "utf8");
			add(parseHostsJson(JSON.parse(raw)));
		} catch {
			// File missing or unreadable; continue to next fallback source.
		}
	}
	try {
		const sshConfig = await readFile(join(home, ".ssh", "config"), "utf8");
		add(readSshConfigAliases(sshConfig));
	} catch {
		// ~/.ssh/config missing or unreadable.
	}
	try {
		const stateRaw = await readFile(join(agentDir, "pi-lab-tools", "ssh-hosts-state.json"), "utf8");
		mergePersistedState(merged, seen, parsePersistedStateHosts(JSON.parse(stateRaw)));
	} catch {
		// Persisted SSH activity state missing or unreadable.
	}
	return merged;
}

/** Query the host over `pi-lab-tools:ssh-hosts/v1`, falling back to local read-only files if unclaimed. */
export async function resolveSshHosts(
	events?: EventBusLike,
	options?: { agentDir?: string; home?: string },
): Promise<SshHostEntry[]> {
	if (events) {
		let claimed = false;
		let replyPromise: Promise<SshHostEntry[]> | undefined;
		let resolveReply: ((hosts: SshHostEntry[] | Promise<SshHostEntry[]>) => void) | undefined;
		const request: SshHostsRequest = {
			v: 1,
			claim: () => {
				if (claimed) return;
				claimed = true;
				replyPromise = new Promise<SshHostEntry[]>((resolve) => {
					resolveReply = (value) => resolve(Promise.resolve(value));
				});
			},
			reply: (hosts) => {
				if (!claimed) {
					claimed = true;
					replyPromise = Promise.resolve(hosts);
					return;
				}
				resolveReply?.(hosts);
			},
		};
		events.emit(LAB_TOOLS_SSH_HOSTS_TOPIC, request);
		if (claimed && replyPromise) {
			const list = await replyPromise;
			return Array.isArray(list) ? list : [];
		}
	}
	return readFallbackSshHosts(options);
}

const sshHostsParams = Type.Object({});

export interface SshHostsDetails {
	v: 1;
	hosts: SshHostEntry[];
}

export function makeSshHostsTool(options?: {
	events?: EventBusLike;
	hosts?: () => Promise<SshHostEntry[]>;
	agentDir?: string;
	home?: string;
}): ToolDefinition<typeof sshHostsParams, SshHostsDetails> {
	return {
		name: "ssh_hosts",
		label: "SSH hosts",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description:
			"List registered remote compute machines and ~/.ssh/config host aliases (alias, display name, kind, platform, status). Use an alias as the host argument to ssh. Read-only; never opens a connection.（列出远程算力服务器主机）",
		promptSnippet: "ssh_hosts()",
		parameters: sshHostsParams,
		execute: async (): Promise<AgentToolResult<SshHostsDetails>> => {
			const list = options?.hosts
				? await options.hosts()
				: await resolveSshHosts(options?.events, {
						agentDir: options?.agentDir,
						home: options?.home,
					});
			const text = list.length
				? list
						.map(
							(h) =>
								`- ${h.alias} (${h.displayName}; ${h.kind}${h.platform ? `, ${h.platform}` : ""}${h.status ? `, ${h.status}` : ""})`,
						)
						.join("\n")
				: "No SSH hosts are configured. Add hosts in your host settings or configure Host aliases in ~/.ssh/config.";
			return { content: [{ type: "text", text }], details: { v: 1, hosts: list } };
		},
	};
}
