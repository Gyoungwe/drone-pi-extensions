import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { resolvePiAgentDir } from "@gyoungwe/node-runtime/pi-settings";
import { Type } from "typebox";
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

/** Read-only fallback host discovery from `<agentDir>/drone/compute/hosts.json` and `~/.ssh/config`. */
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
			merged.push(entry);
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
			"List registered remote compute machines and ~/.ssh/config host aliases (alias, display name, kind, platform, status). Use an alias as the host argument to ssh. Read-only; never opens a connection.",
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
