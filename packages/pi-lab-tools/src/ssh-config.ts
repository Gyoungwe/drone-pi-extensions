import type { SshHostEntry } from "./contracts.ts";

/** Parse concrete `Host` aliases from an OpenSSH config string (ignores wildcards and negations). */
export function readSshConfigAliases(configText: string): SshHostEntry[] {
	const seen = new Set<string>();
	const entries: SshHostEntry[] = [];
	for (const rawLine of configText.split(/\r?\n/u)) {
		const line = rawLine.replace(/#.*$/u, "").trim();
		if (!line) continue;
		const match = /^Host\s+(.+)$/iu.exec(line);
		if (!match?.[1]) continue;
		for (const token of match[1].trim().split(/\s+/u)) {
			if (!token || token.startsWith("!") || /[*?]/u.test(token)) continue;
			const key = token.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			entries.push({ alias: token, displayName: token, kind: "ssh-config" });
		}
	}
	return entries;
}

function normalizeHostEntry(raw: unknown): SshHostEntry | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const item = raw as Record<string, unknown>;
	const alias = typeof item.alias === "string" ? item.alias.trim() : "";
	if (!alias) return null;
	const displayName =
		typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim() : alias;
	const kind = typeof item.kind === "string" && item.kind.trim() ? item.kind.trim() : "ssh";
	return {
		alias,
		displayName,
		kind,
		...(typeof item.platform === "string" && item.platform.trim() ? { platform: item.platform.trim() } : {}),
		...(typeof item.status === "string" && item.status.trim() ? { status: item.status.trim() } : {}),
	};
}

/** Parse `<agentDir>/drone/compute/hosts.json` (array, `{ hosts: [...] }`, or durable envelope). */
export function parseHostsJson(raw: unknown): SshHostEntry[] {
	if (!raw || typeof raw !== "object") return [];
	const record = raw as Record<string, unknown>;
	const list = Array.isArray(raw)
		? raw
		: Array.isArray(record.hosts)
			? record.hosts
			: record.data && typeof record.data === "object"
				? parseHostsJson(record.data)
				: [];
	const out: SshHostEntry[] = [];
	for (const item of list) {
		const entry = normalizeHostEntry(item);
		if (entry) out.push(entry);
	}
	return out;
}

/** Match display name or alias (case-insensitive) to the registered SSH alias; returns input if unknown. */
export function resolveRegisteredHost(host: string, hosts: readonly SshHostEntry[]): string {
	const wanted = host.trim().toLowerCase();
	const match = hosts.find(
		(entry) => entry.alias.toLowerCase() === wanted || entry.displayName.trim().toLowerCase() === wanted,
	);
	return match ? match.alias : host;
}
