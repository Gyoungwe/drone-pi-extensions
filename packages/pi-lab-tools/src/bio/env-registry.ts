import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { EnvRecord, EnvRegistry } from "../contracts.ts";
import { BIO_TOOLS, parseVersion } from "./environment.ts";

export const ENV_REGISTRY_DIR = "pi-lab-tools";
export const ENV_REGISTRY_FILE = "bio-envs.json";
export const ENV_REGISTRY_LIMIT = 100;
const NAME = /^[A-Za-z0-9._-]{1,64}$/u;

const TOOL_ALIASES: string[][] = [
	["iqtree", "iqtree2", "iqtree3"],
	["fasttree", "fasttreemp"],
	["blast", "blastn", "blastp"],
	["hmmer", "hmmsearch", "hmmscan"],
	["bwa", "bwa-mem2"],
];

export function canonicalTool(name: string): string {
	const lower = name.trim().toLowerCase();
	return TOOL_ALIASES.find((group) => group.includes(lower))?.[0] ?? lower;
}

export function registryPath(agentDir: string): string {
	return join(agentDir, ENV_REGISTRY_DIR, ENV_REGISTRY_FILE);
}

export function legacyRegistryPaths(agentDir: string): string[] {
	return [join(agentDir, "drone", "environments.json"), join(agentDir, "environments.json")];
}

export function emptyRegistry(): EnvRegistry {
	return { version: 1, envs: [] };
}

export function normalizeRegistry(value: unknown): EnvRegistry {
	if (!value || typeof value !== "object" || Array.isArray(value)) return emptyRegistry();
	const record = value as Record<string, unknown>;
	const unwrapped =
		"data" in record && record.data && typeof record.data === "object"
			? (record.data as Partial<EnvRegistry>)
			: (record as Partial<EnvRegistry>);
	if (unwrapped.version !== 1 || !Array.isArray(unwrapped.envs)) return emptyRegistry();
	const envs = unwrapped.envs.filter(
		(e): e is EnvRecord =>
			!!e &&
			typeof e.name === "string" &&
			NAME.test(e.name) &&
			typeof e.host === "string" &&
			typeof e.manager === "string" &&
			typeof e.tools === "object" &&
			e.tools !== null,
	);
	return { version: 1, envs: envs.slice(-ENV_REGISTRY_LIMIT) };
}

/** Load `<agentDir>/pi-lab-tools/bio-envs.json`, falling back to legacy Drone registry paths if absent. */
export async function loadRegistry(agentDir: string): Promise<EnvRegistry> {
	for (const file of [registryPath(agentDir), ...legacyRegistryPaths(agentDir)]) {
		try {
			const raw = await readFile(file, "utf8");
			return normalizeRegistry(JSON.parse(raw));
		} catch {
			// File does not exist or is unreadable; try next path.
		}
	}
	return emptyRegistry();
}

/** Atomic write to `<agentDir>/pi-lab-tools/bio-envs.json`. */
export async function saveRegistry(agentDir: string, registry: EnvRegistry): Promise<void> {
	const file = registryPath(agentDir);
	await mkdir(dirname(file), { recursive: true });
	const tmp = `${file}.${randomUUID()}.tmp`;
	const normalized = normalizeRegistry(registry);
	await writeFile(tmp, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
	await rename(tmp, file);
}

export function upsertEnv(registry: EnvRegistry, record: EnvRecord): EnvRegistry {
	if (!NAME.test(record.name)) throw new Error(`invalid environment name: ${record.name}`);
	const envs = registry.envs.filter((e) => !(e.host === record.host && e.name === record.name));
	const previous = registry.envs.find((e) => e.host === record.host && e.name === record.name);
	envs.push({ ...previous, ...record, createdAt: previous?.createdAt ?? record.createdAt });
	return { version: 1, envs: envs.slice(-ENV_REGISTRY_LIMIT) };
}

export function removeEnv(registry: EnvRegistry, host: string, name: string): EnvRegistry {
	return { version: 1, envs: registry.envs.filter((e) => !(e.host === host && e.name === name)) };
}

export function envsOnHost(registry: EnvRegistry, host = "local"): EnvRecord[] {
	return registry.envs.filter((e) => e.host === host);
}

export function findReusable(registry: EnvRegistry, host: string, tools: readonly string[]): EnvRecord[] {
	const wanted = [...new Set(tools.map(canonicalTool))];
	return envsOnHost(registry, host)
		.filter((e) => e.status !== "broken")
		.filter((e) => {
			const have = new Set(Object.keys(e.tools).map(canonicalTool));
			for (const p of e.packages ?? []) have.add(canonicalTool(p));
			return wanted.every((t) => have.has(t));
		})
		.sort((a, b) => (b.verifiedAt ?? "").localeCompare(a.verifiedAt ?? ""));
}

export function versionArgs(tool: string): string[] {
	const exact = Object.entries(BIO_TOOLS).find(([name]) => name.toLowerCase() === tool.toLowerCase());
	return exact ? exact[1] : ["--version"];
}

/** Build command argv to verify a tool inside conda/mamba/micromamba/uv/venv/system environments. */
export function verifyArgv(record: Pick<EnvRecord, "manager" | "name" | "prefix">, tool: string): string[] {
	const args = versionArgs(tool);
	if (record.manager === "system") return [tool, ...args];
	if (record.manager === "venv") {
		return record.prefix ? [`${record.prefix.replace(/\/+$/u, "")}/bin/${tool}`, ...args] : [tool, ...args];
	}
	if (record.manager === "uv") {
		return record.prefix
			? [`${record.prefix.replace(/\/+$/u, "")}/bin/${tool}`, ...args]
			: ["uv", "run", tool, ...args];
	}
	const target = record.prefix ? ["-p", record.prefix] : ["-n", record.name];
	return [record.manager, "run", ...target, tool, ...args];
}

export function shellQuote(value: string): string {
	return /^[A-Za-z0-9._\-/:=@+]+$/u.test(value) ? value : `'${value.replace(/'/gu, `'\\''`)}'`;
}

export function remoteVerifyScript(record: EnvRecord, tools: readonly string[]): string {
	return tools
		.map((tool) => {
			const cmd = verifyArgv(record, tool).map(shellQuote).join(" ");
			return `if out=$(${cmd} 2>&1); then printf 'tool\\t%s\\t%s\\n' ${shellQuote(tool)} "$(printf '%s' "$out" | head -n 5 | tr '\\n\\t' '  ')"; else printf 'tool\\t%s\\tMISSING\\n' ${shellQuote(tool)}; fi`;
		})
		.join("\n");
}

export function parseVerifyOutput(output: string): Record<string, string | null> {
	const result: Record<string, string | null> = {};
	for (const line of output.split(/\r?\n/u)) {
		const [key, tool, value = ""] = line.split("\t");
		if (key !== "tool" || !tool) continue;
		result[tool] = value === "MISSING" ? null : parseVersion(value);
	}
	return result;
}

export function applyVerification(
	record: EnvRecord,
	observed: Record<string, string | null>,
	now: string,
): EnvRecord {
	const tools = { ...record.tools };
	let missing = 0;
	for (const [tool, version] of Object.entries(observed)) {
		if (version) tools[tool] = version;
		else {
			delete tools[tool];
			missing++;
		}
	}
	const checked = Object.keys(observed).length;
	return {
		...record,
		tools,
		verifiedAt: now,
		status: checked > 0 && missing === checked ? "broken" : "ok",
	};
}

export function formatRecord(e: EnvRecord): string {
	const tools = Object.entries(e.tools)
		.map(([t, v]) => `${t} ${v}`)
		.join(", ");
	return `- ${e.name} @ ${e.host} (${e.manager}${e.prefix ? `, ${e.prefix}` : ""}${e.platform ? `, ${e.platform}` : ""}; ${e.status}${e.verifiedAt ? `, verified ${e.verifiedAt.slice(0, 16)}` : ""})${tools ? `: ${tools}` : ""}${e.purpose ? ` — ${e.purpose}` : ""}`;
}
