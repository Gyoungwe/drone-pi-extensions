import { assertSafeBundleRelativePath } from "./content-scan.js";
import { isValidSlug } from "./frontmatter.js";
import { assertSafeHttpsUrl } from "./url-guard.js";

export interface MarketplaceSkillRef {
	pluginName: string;
	slug: string;
	relativePath: string;
	sourceRepo?: string;
	subdirPath: string;
	ref: string;
	commitSha?: string;
	description: string;
	license?: string;
	category?: string;
}

export interface MarketplaceMcpServerEntry {
	name: string;
	pluginName: string;
	transport: "streamable-http" | "stdio" | "reference";
	url?: string;
	command?: string;
	args?: string[];
	configPath?: string;
	exposure: "deferred" | "codemode";
}

export interface ParsedClaudePlugin {
	name: string;
	description: string;
	version?: string;
	category?: string;
	license?: string;
	sourceKind: "relative" | "git-subdir" | "github" | "url";
	sourceRepo?: string;
	sourceUrl?: string;
	subdirPath: string;
	ref: string;
	commitSha?: string;
	skills: MarketplaceSkillRef[];
	mcpServers: MarketplaceMcpServerEntry[];
	skippedUnsupported: string[];
}

export interface ParsedClaudeMarketplace {
	name: string;
	description?: string;
	owner?: string;
	plugins: ParsedClaudePlugin[];
	skills: MarketplaceSkillRef[];
	mcpServers: MarketplaceMcpServerEntry[];
	skippedUnsupported: string[];
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UNSUPPORTED_PLUGIN_FIELDS = [
	"hooks",
	"commands",
	"agents",
	"lspServers",
	"outputStyles",
	"installScript",
	"postInstall",
	"setup",
] as const;
const CODEMODE_NAME_RE = /tooluniverse|universe|catalog|all[-_]?tools/iu;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/iu;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeRelativeSubpath(raw: string): string {
	const cleaned = raw.trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
	if (!cleaned || cleaned === ".") return "";
	return assertSafeBundleRelativePath(cleaned).replaceAll("\\", "/");
}

function extractGitHubRepoFromUrl(rawUrl: string): string | undefined {
	const parsed = assertSafeHttpsUrl(rawUrl);
	if (parsed.hostname.toLowerCase() !== "github.com") return undefined;
	const parts = parsed.pathname.split("/").filter(Boolean);
	const owner = parts[0];
	const rawRepo = parts[1];
	if (!owner || !rawRepo) return undefined;
	return `${owner}/${rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo}`;
}

function determineMcpExposure(serverName: string, entry: Record<string, unknown>): "deferred" | "codemode" {
	const toolCount = typeof entry.toolCount === "number" ? entry.toolCount : 0;
	if (
		entry.codemode === true ||
		entry.exposure === "codemode" ||
		toolCount >= 50 ||
		CODEMODE_NAME_RE.test(serverName)
	) {
		return "codemode";
	}
	return "deferred";
}

export function parsePluginMcpJson(
	raw: string | Record<string, unknown>,
	pluginName = "plugin",
): MarketplaceMcpServerEntry[] {
	const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
	if (!isPlainRecord(parsed)) throw new Error("Invalid .mcp.json: expected a JSON object.");
	const container = isPlainRecord(parsed.mcpServers) ? parsed.mcpServers : parsed;
	const servers: MarketplaceMcpServerEntry[] = [];
	for (const [key, value] of Object.entries(container)) {
		if (UNSAFE_KEYS.has(key) || !isPlainRecord(value)) continue;
		const url = asString(value.url);
		const command = asString(value.command);
		const exposure = determineMcpExposure(key, value);
		if (url) {
			servers.push({
				name: key,
				pluginName,
				transport: "streamable-http",
				url: assertSafeHttpsUrl(url).href,
				exposure,
			});
		} else if (command) {
			const args = Array.isArray(value.args)
				? value.args.filter((item): item is string => typeof item === "string").slice(0, 64)
				: undefined;
			servers.push({
				name: key,
				pluginName,
				transport: "stdio",
				command,
				...(args ? { args } : {}),
				exposure,
			});
		}
	}
	return servers;
}

interface ResolvedPluginSource {
	sourceKind: "relative" | "git-subdir" | "github" | "url";
	sourceRepo?: string;
	sourceUrl?: string;
	subdirPath: string;
	ref: string;
	commitSha?: string;
}

function resolvePluginSource(
	rawSource: unknown,
	defaultRepo?: string,
	defaultRef = "main",
): ResolvedPluginSource {
	if (typeof rawSource === "string") {
		return {
			sourceKind: "relative" as const,
			sourceRepo: defaultRepo,
			subdirPath: normalizeRelativeSubpath(rawSource),
			ref: defaultRef,
		};
	}
	if (!isPlainRecord(rawSource)) throw new Error("Invalid plugin source in marketplace.json.");
	const kind = asString(rawSource.source);
	const ref = asString(rawSource.ref) ?? defaultRef;
	const rawSha = asString(rawSource.sha);
	const commitSha = rawSha && HEX_SHA_RE.test(rawSha) ? rawSha.toLowerCase() : undefined;
	const subdirPath = normalizeRelativeSubpath(asString(rawSource.path) ?? "");

	if (kind === "git-subdir" || kind === "url") {
		const url = asString(rawSource.url);
		if (!url) throw new Error(`${kind} source requires url.`);
		const safeUrl = assertSafeHttpsUrl(url);
		return {
			sourceKind: kind,
			sourceRepo: extractGitHubRepoFromUrl(safeUrl.href),
			sourceUrl: safeUrl.href,
			subdirPath,
			ref,
			...(commitSha ? { commitSha } : {}),
		};
	}
	if (kind === "github") {
		const repo = asString(rawSource.repo);
		if (!repo || !/^[^/\s]+\/[^/\s]+$/u.test(repo)) throw new Error("Invalid github plugin repo.");
		return {
			sourceKind: "github" as const,
			sourceRepo: repo,
			sourceUrl: `https://github.com/${repo}`,
			subdirPath,
			ref,
			...(commitSha ? { commitSha } : {}),
		};
	}
	throw new Error(`Unsupported plugin source kind: ${String(kind)}`);
}

function slugFromPath(pathValue: string, fallback: string): string {
	const segments = pathValue.split("/");
	let lastSegment = "";
	for (let i = segments.length - 1; i >= 0; i -= 1) {
		const seg = segments[i];
		if (seg) {
			lastSegment = seg;
			break;
		}
	}
	const candidate = (lastSegment || fallback).toLowerCase();
	const sanitized = candidate.replaceAll(/[^a-z0-9._-]+/gu, "-").replaceAll(/^-+|-+$/gu, "");
	return isValidSlug(sanitized) ? sanitized : "skill";
}

function parseSinglePlugin(
	entry: Record<string, unknown>,
	defaultRepo?: string,
	defaultRef = "main",
): ParsedClaudePlugin {
	const name = asString(entry.name);
	if (!name) throw new Error("Marketplace plugin entry missing required name.");
	const description = asString(entry.description) ?? "";
	const version = asString(entry.version);
	const category = asString(entry.category);
	const license = asString(entry.license);
	const src = resolvePluginSource(entry.source ?? "./", defaultRepo, defaultRef);

	const skippedUnsupported: string[] = [];
	for (const field of UNSUPPORTED_PLUGIN_FIELDS) {
		if (Object.hasOwn(entry, field) && entry[field] !== undefined && entry[field] !== null) {
			skippedUnsupported.push(`${name}:${field}`);
		}
	}

	const rawSkills = Array.isArray(entry.skills)
		? entry.skills.filter((item): item is string => typeof item === "string")
		: typeof entry.skills === "string"
			? [entry.skills]
			: [];

	const skills: MarketplaceSkillRef[] = rawSkills.map((rawSkillPath) => {
		const rel = normalizeRelativeSubpath(rawSkillPath);
		const subdirPath = [src.subdirPath, rel].filter(Boolean).join("/");
		return {
			pluginName: name,
			slug: slugFromPath(rel || subdirPath, name),
			relativePath: rel || ".",
			...(src.sourceRepo ? { sourceRepo: src.sourceRepo } : {}),
			subdirPath,
			ref: src.ref,
			...(src.commitSha ? { commitSha: src.commitSha } : {}),
			description,
			...(license ? { license } : {}),
			...(category ? { category } : {}),
		};
	});

	const mcpServers: MarketplaceMcpServerEntry[] = [];
	if (typeof entry.mcpServers === "string") {
		const configPath = normalizeRelativeSubpath(entry.mcpServers);
		mcpServers.push({
			name: `${name}-mcp`,
			pluginName: name,
			transport: "reference",
			configPath: [src.subdirPath, configPath].filter(Boolean).join("/"),
			exposure: determineMcpExposure(name, entry),
		});
	} else if (isPlainRecord(entry.mcpServers)) {
		mcpServers.push(...parsePluginMcpJson(entry.mcpServers, name));
	}

	return {
		name,
		description,
		...(version ? { version } : {}),
		...(category ? { category } : {}),
		...(license ? { license } : {}),
		...src,
		skills,
		mcpServers,
		skippedUnsupported,
	};
}

export function parseClaudeMarketplace(
	raw: string | Record<string, unknown>,
	options: { defaultRepo?: string; defaultRef?: string } = {},
): ParsedClaudeMarketplace {
	const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
	if (!isPlainRecord(parsed) || !Array.isArray(parsed.plugins)) {
		throw new Error("Invalid .claude-plugin/marketplace.json: expected object with plugins array.");
	}
	const name = asString(parsed.name) ?? "marketplace";
	const metadata = isPlainRecord(parsed.metadata) ? parsed.metadata : undefined;
	const ownerObj = isPlainRecord(parsed.owner) ? parsed.owner : undefined;
	const plugins: ParsedClaudePlugin[] = [];
	const skills: MarketplaceSkillRef[] = [];
	const mcpServers: MarketplaceMcpServerEntry[] = [];
	const skippedUnsupported: string[] = [];

	for (const item of parsed.plugins) {
		if (!isPlainRecord(item)) continue;
		const plugin = parseSinglePlugin(item, options.defaultRepo, options.defaultRef ?? "main");
		plugins.push(plugin);
		skills.push(...plugin.skills);
		mcpServers.push(...plugin.mcpServers);
		skippedUnsupported.push(...plugin.skippedUnsupported);
	}

	return {
		name,
		...(asString(metadata?.description) ? { description: asString(metadata?.description) } : {}),
		...(asString(ownerObj?.name) ? { owner: asString(ownerObj?.name) } : {}),
		plugins,
		skills,
		mcpServers,
		skippedUnsupported,
	};
}
