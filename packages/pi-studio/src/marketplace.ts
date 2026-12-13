import { assertSafeBundleRelativePath, hasControlChars } from "./content-scan.js";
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

interface ResolvedPluginSource {
	sourceKind: "relative" | "git-subdir" | "github" | "url";
	sourceRepo?: string;
	sourceUrl?: string;
	subdirPath: string;
	ref: string;
	commitSha?: string;
}

export interface ParsedClaudePlugin extends ResolvedPluginSource {
	name: string;
	description: string;
	version?: string;
	category?: string;
	license?: string;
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
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_MARKETPLACE_PLUGINS = 256;
const MAX_MCP_SERVERS = 128;
const SAFE_REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/u;
const UNSUPPORTED_PLUGIN_FIELDS =
	"hooks,commands,agents,lspServers,outputStyles,installScript,postInstall,postinstall,preinstall,scripts,setup".split(
		",",
	);
const CODEMODE_NAME_RE = /tooluniverse|universe|catalog|all[-_]?tools/iu;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/iu;

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const own = (record: Record<string, unknown>, key: string): unknown =>
	Object.hasOwn(record, key) ? record[key] : undefined;
const asString = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const isSafeRepoSegment = (seg: string): boolean =>
	SAFE_REPO_SEGMENT_RE.test(seg) && seg !== "." && seg !== ".." && !seg.includes("..");

function parseJsonSafe(raw: string | Record<string, unknown>, label: string): unknown {
	if (typeof raw !== "string") return raw;
	if (Buffer.byteLength(raw, "utf8") > MAX_MANIFEST_BYTES) {
		throw new Error(`${label} exceeds maximum size (${MAX_MANIFEST_BYTES} bytes).`);
	}
	return JSON.parse(raw, (key, value) => (UNSAFE_KEYS.has(key) ? undefined : value));
}

function assertSafeIdentifier(raw: string, label: string): string {
	const bad =
		!raw || raw.length > 128 || UNSAFE_KEYS.has(raw) || hasControlChars(raw) || /[/\\]|\.\./u.test(raw);
	if (bad) throw new Error(`Unsafe ${label} rejected: ${raw.slice(0, 64)}`);
	return raw;
}

function assertSafeGitRef(raw: string): string {
	const invalid =
		!raw ||
		raw.length > 128 ||
		raw === "." ||
		raw.includes("..") ||
		raw.startsWith("-") ||
		raw.startsWith("/") ||
		raw.endsWith("/") ||
		raw.endsWith(".") ||
		raw.includes("//") ||
		hasControlChars(raw) ||
		/[\s\\?#~^:*[\]]|@\{/u.test(raw);
	if (invalid) throw new Error(`Unsafe git ref rejected: ${raw.slice(0, 64)}`);
	return raw;
}

function normalizeRelativeSubpath(raw: string): string {
	const cleaned = raw.trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
	return !cleaned || cleaned === "." ? "" : assertSafeBundleRelativePath(cleaned).replaceAll("\\", "/");
}

function joinSafeSubpath(base: string, rel: string): string {
	const joined = [base, rel].filter(Boolean).join("/");
	if (joined.length > 256) throw new Error(`Combined subpath exceeds 256 chars: ${joined.slice(0, 64)}`);
	return joined;
}

function extractGitHubRepoFromUrl(rawUrl: string): string | undefined {
	const parsed = assertSafeHttpsUrl(rawUrl);
	if (parsed.hostname.toLowerCase() !== "github.com") return undefined;
	const parts = parsed.pathname.split("/").filter(Boolean);
	if (!parts[0] || !parts[1]) return undefined;
	let owner: string;
	let rawRepo: string;
	try {
		owner = decodeURIComponent(parts[0]);
		rawRepo = decodeURIComponent(parts[1]);
	} catch {
		throw new Error(`Malformed percent-encoding in GitHub URL: ${rawUrl}`);
	}
	const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
	if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) {
		throw new Error(`Unsafe GitHub repository in URL: ${rawUrl}`);
	}
	return `${owner}/${repo}`;
}

function determineMcpExposure(serverName: string, entry: Record<string, unknown>): "deferred" | "codemode" {
	const rawToolCount = own(entry, "toolCount");
	const toolCount = typeof rawToolCount === "number" ? rawToolCount : 0;
	if (
		own(entry, "codemode") === true ||
		own(entry, "exposure") === "codemode" ||
		toolCount >= 50 ||
		CODEMODE_NAME_RE.test(serverName)
	) {
		return "codemode";
	}
	return "deferred";
}

function parseStdioArgs(rawArgs: unknown): string[] | undefined {
	if (!Array.isArray(rawArgs)) return undefined;
	return rawArgs
		.slice(0, 64)
		.filter((item): item is string => typeof item === "string")
		.map((item) => {
			if (item.length > 1024 || hasControlChars(item)) throw new Error("Unsafe stdio MCP argument rejected.");
			return item;
		});
}

export function parsePluginMcpJson(
	raw: string | Record<string, unknown>,
	pluginName = "plugin",
): MarketplaceMcpServerEntry[] {
	const parsed = parseJsonSafe(raw, ".mcp.json");
	if (!isPlainRecord(parsed)) throw new Error("Invalid .mcp.json: expected a JSON object.");
	const mcpField = own(parsed, "mcpServers");
	const container = isPlainRecord(mcpField) ? mcpField : parsed;
	const servers: MarketplaceMcpServerEntry[] = [];
	for (const [key, value] of Object.entries(container)) {
		if (UNSAFE_KEYS.has(key) || !isPlainRecord(value)) continue;
		if (servers.length >= MAX_MCP_SERVERS)
			throw new Error(`.mcp.json exceeds maximum server count (${MAX_MCP_SERVERS}).`);
		const name = assertSafeIdentifier(key, "MCP server name");
		const url = asString(own(value, "url"));
		const command = asString(own(value, "command"));
		const exposure = determineMcpExposure(name, value);
		if (url) {
			servers.push({
				name,
				pluginName,
				transport: "streamable-http",
				url: assertSafeHttpsUrl(url).href,
				exposure,
			});
		} else if (command) {
			if (command.length > 256 || hasControlChars(command))
				throw new Error(`Unsafe stdio MCP command rejected for ${name}.`);
			const args = parseStdioArgs(own(value, "args"));
			servers.push({ name, pluginName, transport: "stdio", command, ...(args ? { args } : {}), exposure });
		}
	}
	return servers;
}

function resolvePluginSource(
	rawSource: unknown,
	defaultRepo?: string,
	defaultRef = "main",
): ResolvedPluginSource {
	const safeDefaultRef = assertSafeGitRef(defaultRef);
	if (typeof rawSource === "string") {
		return {
			sourceKind: "relative" as const,
			sourceRepo: defaultRepo,
			subdirPath: normalizeRelativeSubpath(rawSource),
			ref: safeDefaultRef,
		};
	}
	if (!isPlainRecord(rawSource)) throw new Error("Invalid plugin source in marketplace.json.");
	const kind = asString(own(rawSource, "source"));
	const ref = assertSafeGitRef(asString(own(rawSource, "ref")) ?? safeDefaultRef);
	const rawSha = asString(own(rawSource, "sha"));
	const commitSha = rawSha && HEX_SHA_RE.test(rawSha) ? rawSha.toLowerCase() : undefined;
	const subdirPath = normalizeRelativeSubpath(asString(own(rawSource, "path")) ?? "");

	if (kind === "git-subdir" || kind === "url") {
		const url = asString(own(rawSource, "url"));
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
		const [owner, repoName, extra] = (asString(own(rawSource, "repo")) ?? "").split("/");
		if (
			!owner ||
			!repoName ||
			extra !== undefined ||
			!isSafeRepoSegment(owner) ||
			!isSafeRepoSegment(repoName)
		)
			throw new Error("Invalid github plugin repo.");
		const normalizedRepo = `${owner}/${repoName.endsWith(".git") ? repoName.slice(0, -4) : repoName}`;
		return {
			sourceKind: "github" as const,
			sourceRepo: normalizedRepo,
			sourceUrl: `https://github.com/${normalizedRepo}`,
			subdirPath,
			ref,
			...(commitSha ? { commitSha } : {}),
		};
	}
	throw new Error(`Unsupported plugin source kind: ${String(kind)}`);
}

function slugFromPath(pathValue: string, fallback: string): string {
	const lastSegment = pathValue.split("/").findLast(Boolean) ?? "";
	const sanitized = (lastSegment || fallback)
		.toLowerCase()
		.replaceAll(/[^a-z0-9._-]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "");
	return isValidSlug(sanitized) ? sanitized : "skill";
}

function collectUnsupportedFields(entry: Record<string, unknown>, prefix: string): string[] {
	return UNSUPPORTED_PLUGIN_FIELDS.filter((f) => {
		const val = own(entry, f);
		return val !== undefined && val !== null;
	}).map((f) => `${prefix}:${f}`);
}

function parsePluginMcpField(
	entry: Record<string, unknown>,
	pluginName: string,
	subdirPath: string,
): MarketplaceMcpServerEntry[] {
	const rawMcp = own(entry, "mcpServers");
	if (typeof rawMcp === "string" || Array.isArray(rawMcp)) {
		const rawPaths = (typeof rawMcp === "string" ? [rawMcp] : rawMcp)
			.filter((item): item is string => typeof item === "string")
			.slice(0, MAX_MCP_SERVERS);
		return rawPaths.map((rawPath, idx) => {
			const configPath = normalizeRelativeSubpath(rawPath);
			if (!configPath) throw new Error(`Invalid empty mcpServers config path in plugin ${pluginName}.`);
			return {
				name: idx === 0 ? `${pluginName}-mcp` : `${pluginName}-mcp-${idx + 1}`,
				pluginName,
				transport: "reference" as const,
				configPath: joinSafeSubpath(subdirPath, configPath),
				exposure: determineMcpExposure(pluginName, entry),
			};
		});
	}
	return isPlainRecord(rawMcp) ? parsePluginMcpJson(rawMcp, pluginName) : [];
}

function parseSinglePlugin(
	entry: Record<string, unknown>,
	defaultRepo?: string,
	defaultRef = "main",
): ParsedClaudePlugin {
	const rawName = asString(own(entry, "name"));
	if (!rawName) throw new Error("Marketplace plugin entry missing required name.");
	const name = assertSafeIdentifier(rawName, "plugin name");
	const description = asString(own(entry, "description")) ?? "";
	const version = asString(own(entry, "version"));
	const category = asString(own(entry, "category"));
	const license = asString(own(entry, "license"));
	const src = resolvePluginSource(own(entry, "source") ?? "./", defaultRepo, defaultRef);
	const skippedUnsupported = collectUnsupportedFields(entry, name);

	const skillsField = own(entry, "skills");
	const rawSkills = Array.isArray(skillsField)
		? skillsField.filter((item): item is string => typeof item === "string")
		: typeof skillsField === "string"
			? [skillsField]
			: [];

	const skills: MarketplaceSkillRef[] = rawSkills.map((rawSkillPath) => {
		const rel = normalizeRelativeSubpath(rawSkillPath);
		const subdirPath = joinSafeSubpath(src.subdirPath, rel);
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

	const mcpServers = parsePluginMcpField(entry, name, src.subdirPath);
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
	const parsed = parseJsonSafe(raw, ".claude-plugin/marketplace.json");
	if (!isPlainRecord(parsed) || !Array.isArray(own(parsed, "plugins"))) {
		throw new Error("Invalid .claude-plugin/marketplace.json: expected object with plugins array.");
	}
	const rawPlugins = own(parsed, "plugins") as unknown[];
	if (rawPlugins.length > MAX_MARKETPLACE_PLUGINS) {
		throw new Error(`Marketplace exceeds maximum plugin count (${MAX_MARKETPLACE_PLUGINS}).`);
	}
	const rawName = asString(own(parsed, "name"));
	const name = rawName ? assertSafeIdentifier(rawName, "marketplace name") : "marketplace";
	const metaField = own(parsed, "metadata");
	const ownerField = own(parsed, "owner");
	const description = isPlainRecord(metaField) ? asString(own(metaField, "description")) : undefined;
	const owner = isPlainRecord(ownerField) ? asString(own(ownerField, "name")) : undefined;
	const plugins: ParsedClaudePlugin[] = [];
	const skills: MarketplaceSkillRef[] = [];
	const mcpServers: MarketplaceMcpServerEntry[] = [];
	const skippedUnsupported = collectUnsupportedFields(parsed, name);

	for (const item of rawPlugins) {
		if (!isPlainRecord(item)) continue;
		const plugin = parseSinglePlugin(item, options.defaultRepo, options.defaultRef ?? "main");
		plugins.push(plugin);
		skills.push(...plugin.skills);
		mcpServers.push(...plugin.mcpServers);
		skippedUnsupported.push(...plugin.skippedUnsupported);
	}
	return {
		name,
		...(description ? { description } : {}),
		...(owner ? { owner } : {}),
		plugins,
		skills,
		mcpServers,
		skippedUnsupported,
	};
}
