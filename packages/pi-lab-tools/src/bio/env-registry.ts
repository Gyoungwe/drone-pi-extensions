import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeJsonAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { ENV_MANAGER_VALUES, type EnvRecord, type EnvRegistry } from "../contracts.js";
import { BIO_TOOLS, type DiscoveredEnv, parseVersion } from "./environment.js";

const ENV_REGISTRY_DIR = "pi-lab-tools";
const ENV_REGISTRY_FILE = "bio-envs.json";
const ENV_REGISTRY_LIMIT = 100;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/u;
const VALID_MANAGERS = new Set<string>(ENV_MANAGER_VALUES);

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function stripTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
	return end === value.length ? value : value.slice(0, end);
}

function isValidEnvPrefix(prefix: string): boolean {
	if (!prefix || prefix.length > 500 || prefix.startsWith("-") || hasControlChars(prefix)) return false;
	return !prefix.split(/[\\/]/u).includes("..");
}

function assertValidToolName(tool: string): void {
	if (!TOOL_NAME.test(tool) || tool.includes("..")) {
		throw new Error(`invalid tool name: ${tool}`);
	}
}

const TOOL_ALIASES: string[][] = [
	["iqtree", "iqtree2", "iqtree3"],
	["fasttree", "fasttreemp"],
	["blast", "blastn", "blastp"],
	["hmmer", "hmmsearch", "hmmscan"],
	["bwa", "bwa-mem2"],
];

function canonicalTool(name: string): string {
	const lower = name.trim().toLowerCase();
	return TOOL_ALIASES.find((group) => group.includes(lower))?.[0] ?? lower;
}

function legacyRegistryPaths(agentDir: string): string[] {
	return [join(agentDir, "drone", "environments.json"), join(agentDir, "environments.json")];
}

function emptyRegistry(): EnvRegistry {
	return { version: 1, envs: [] };
}

function normalizeRegistry(value: unknown): EnvRegistry {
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
			VALID_MANAGERS.has(e.manager) &&
			(e.prefix === undefined || (typeof e.prefix === "string" && isValidEnvPrefix(e.prefix))) &&
			typeof e.tools === "object" &&
			e.tools !== null,
	);
	return { version: 1, envs: envs.slice(-ENV_REGISTRY_LIMIT) };
}

async function assertSafeRegistryPath(agentDir: string): Promise<string> {
	const canonicalBase = await realpath(resolve(agentDir)).catch(() => resolve(agentDir));
	const dir = join(canonicalBase, ENV_REGISTRY_DIR);
	const file = join(dir, ENV_REGISTRY_FILE);
	for (const candidate of [dir, file]) {
		const info = await lstat(candidate).catch(() => null);
		if (info?.isSymbolicLink()) {
			throw new Error(`bio_env_registry: refusing to access symlinked registry path: ${candidate}`);
		}
		if (info && !isPathWithin(await realpath(candidate), canonicalBase)) {
			throw new Error(`bio_env_registry: registry path escapes agentDir: ${candidate}`);
		}
	}
	return file;
}

/** Load `<agentDir>/pi-lab-tools/bio-envs.json`, falling back to legacy Drone registry paths if absent. */
export async function loadRegistry(agentDir: string): Promise<EnvRegistry> {
	const primary = await assertSafeRegistryPath(agentDir);
	for (const file of [primary, ...legacyRegistryPaths(agentDir)]) {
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
	const file = await assertSafeRegistryPath(agentDir);
	await writeJsonAtomic(file, normalizeRegistry(registry), {
		mkdir: true,
		dirMode: 0o700,
		mode: 0o600,
		exactMode: true,
	});
}

export function upsertEnv(registry: EnvRegistry, record: EnvRecord): EnvRegistry {
	if (!NAME.test(record.name)) throw new Error(`invalid environment name: ${record.name}`);
	if (!VALID_MANAGERS.has(record.manager)) throw new Error(`invalid environment manager: ${record.manager}`);
	if (record.prefix !== undefined && !isValidEnvPrefix(record.prefix)) {
		throw new Error(`invalid environment prefix: ${record.prefix}`);
	}
	const envs = registry.envs.filter((e) => !(e.host === record.host && e.name === record.name));
	const previous = registry.envs.find((e) => e.host === record.host && e.name === record.name);
	envs.push({ ...previous, ...record, createdAt: previous?.createdAt ?? record.createdAt });
	return { version: 1, envs: envs.slice(-ENV_REGISTRY_LIMIT) };
}

/** Merge auto-discovered envs into the registry while preserving user-recorded purpose/verifiedAt/versions. */
export function mergeDiscoveredEnvs(
	registry: EnvRegistry,
	host: string,
	discovered: readonly DiscoveredEnv[],
	now: string,
	platform?: string,
): { registry: EnvRegistry; changed: boolean } {
	let next = registry;
	let changed = false;
	for (const env of discovered) {
		if (!NAME.test(env.name) || !VALID_MANAGERS.has(env.manager)) continue;
		if (env.prefix !== undefined && !isValidEnvPrefix(env.prefix)) continue;
		if (!Object.keys(env.tools).length && !env.packages.length) continue;
		const existing = next.envs.find((e) => e.host === host && e.name === env.name);
		const mergedTools: Record<string, string> = { ...env.tools, ...(existing?.tools ?? {}) };
		const mergedPackages = [...new Set([...(existing?.packages ?? []), ...env.packages])];
		next = upsertEnv(next, {
			...(existing ?? {}),
			name: env.name,
			host,
			manager: existing?.manager ?? env.manager,
			...(existing?.prefix || env.prefix ? { prefix: existing?.prefix ?? env.prefix } : {}),
			tools: mergedTools,
			...(mergedPackages.length ? { packages: mergedPackages } : {}),
			...(existing?.purpose ? { purpose: existing.purpose } : {}),
			...(existing?.platform || platform ? { platform: existing?.platform ?? platform } : {}),
			createdAt: existing?.createdAt ?? now,
			...(existing?.verifiedAt ? { verifiedAt: existing.verifiedAt } : {}),
			status: existing?.status ?? "unverified",
		});
		changed = true;
	}
	return { registry: next, changed };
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

function versionArgs(tool: string): string[] {
	const exact = Object.entries(BIO_TOOLS).find(([name]) => name.toLowerCase() === tool.toLowerCase());
	return exact ? exact[1] : ["--version"];
}

/** Build command argv to verify a tool inside conda/mamba/micromamba/uv/venv/system environments. */
export function verifyArgv(record: Pick<EnvRecord, "manager" | "name" | "prefix">, tool: string): string[] {
	if (!VALID_MANAGERS.has(record.manager)) throw new Error(`invalid environment manager: ${record.manager}`);
	if (!NAME.test(record.name)) throw new Error(`invalid environment name: ${record.name}`);
	if (record.prefix !== undefined && !isValidEnvPrefix(record.prefix)) {
		throw new Error(`invalid environment prefix: ${record.prefix}`);
	}
	assertValidToolName(tool);
	const args = versionArgs(tool);
	if (record.manager === "system") return [tool, ...args];
	if (record.manager === "venv") {
		return record.prefix ? [`${stripTrailingSlashes(record.prefix)}/bin/${tool}`, ...args] : [tool, ...args];
	}
	if (record.manager === "uv") {
		return record.prefix
			? [`${stripTrailingSlashes(record.prefix)}/bin/${tool}`, ...args]
			: ["uv", "run", tool, ...args];
	}
	const target = record.prefix ? ["-p", record.prefix] : ["-n", record.name];
	return [record.manager, "run", ...target, tool, ...args];
}

export function shellQuote(value: string): string {
	return /^[A-Za-z0-9._\-/:=@+]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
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
