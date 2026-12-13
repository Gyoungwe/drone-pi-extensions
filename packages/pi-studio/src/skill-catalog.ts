import { isExecutableScriptPath } from "./content-scan.js";
import { isValidSlug } from "./frontmatter.js";
import type { ParsedClaudeMarketplace } from "./marketplace.js";

export type PresetSkillSourceKind = "agentskills-repo" | "claude-marketplace" | "pi-packages";

export interface PresetSkillSource {
	id: string;
	name: string;
	kind: PresetSkillSourceKind;
	sourceRepo: string;
	ref: string;
	skillsDir?: string;
	manifestPath?: string;
	url: string;
	license: string;
	description: string;
	tags: readonly string[];
}

export interface SkillCatalogEntry {
	slug: string;
	name: string;
	description: string;
	sourceRepo: string;
	subdirPath: string;
	ref: string;
	commitSha?: string;
	hasScripts?: boolean;
	license?: string;
	tags?: string[];
}

export interface GitHubTreeItem {
	path: string;
	type: string;
	mode?: string;
}

export const PRESET_RESEARCH_SKILL_SOURCES: readonly PresetSkillSource[] = [
	{
		id: "k-dense-scientific",
		name: "K-Dense Scientific Agent Skills",
		kind: "agentskills-repo",
		sourceRepo: "K-Dense-AI/scientific-agent-skills",
		ref: "main",
		skillsDir: "skills",
		url: "https://github.com/K-Dense-AI/scientific-agent-skills",
		license: "MIT",
		description:
			"Open bioinformatics, chemistry, clinical, and computational biology skills following agentskills.io.",
		tags: ["bioinformatics", "chemistry", "clinical", "scientific"],
	},
	{
		id: "anthropic-life-sciences",
		name: "Anthropic Life Sciences Plugins",
		kind: "claude-marketplace",
		sourceRepo: "anthropics/life-sciences",
		ref: "main",
		manifestPath: ".claude-plugin/marketplace.json",
		url: "https://github.com/anthropics/life-sciences",
		license: "See per-plugin license",
		description:
			"Life sciences marketplace plugins (skills and deferred MCP declarations extracted read-only).",
		tags: ["life-sciences", "clinical-trials", "protein-design"],
	},
	{
		id: "anthropic-skills",
		name: "Anthropic Official Skills",
		kind: "agentskills-repo",
		sourceRepo: "anthropics/skills",
		ref: "main",
		skillsDir: "skills",
		url: "https://github.com/anthropics/skills",
		license: "Apache-2.0",
		description: "Reference agentskills.io skills from Anthropic.",
		tags: ["official", "general", "documents"],
	},
	{
		id: "openai-skills",
		name: "OpenAI Skills",
		kind: "agentskills-repo",
		sourceRepo: "openai/skills",
		ref: "main",
		skillsDir: "skills",
		url: "https://github.com/openai/skills",
		license: "Apache-2.0",
		description: "OpenAI SKILL.md collection compatible with agentskills.io.",
		tags: ["official", "general"],
	},
	{
		id: "pi-dev-packages",
		name: "Pi Package Registry",
		kind: "pi-packages",
		sourceRepo: "pi.dev/packages",
		ref: "main",
		url: "https://pi.dev/packages",
		license: "Varies per package",
		description: "Native Pi extensions and skill packages from pi.dev.",
		tags: ["pi", "extensions", "packages"],
	},
] as const;

export function marketplaceToCatalogEntries(
	parsed: ParsedClaudeMarketplace,
	defaultRepo: string,
	defaultRef = "main",
): SkillCatalogEntry[] {
	return parsed.skills.map((skill) => ({
		slug: skill.slug,
		name: skill.pluginName === skill.slug ? skill.slug : `${skill.pluginName}/${skill.slug}`,
		description: skill.description,
		sourceRepo: skill.sourceRepo ?? defaultRepo,
		subdirPath: skill.subdirPath,
		ref: skill.ref || defaultRef,
		...(skill.commitSha ? { commitSha: skill.commitSha } : {}),
		...(skill.license ? { license: skill.license } : {}),
		...(skill.category ? { tags: [skill.category] } : {}),
	}));
}

export function parseGitHubTreeToSkillCatalog(
	tree: readonly GitHubTreeItem[],
	options: { sourceRepo: string; ref?: string; commitSha?: string; skillsDir?: string; license?: string },
): SkillCatalogEntry[] {
	const prefix = options.skillsDir ? `${options.skillsDir.replace(/\/+$/u, "")}/` : "";
	const skillDirs = new Map<string, { subdirPath: string; hasSkillMd: boolean; hasScripts: boolean }>();
	for (const item of tree) {
		if (item.type !== "blob" || item.mode === "120000" || !item.path) continue;
		if (prefix && !item.path.startsWith(prefix)) continue;
		const rel = prefix ? item.path.slice(prefix.length) : item.path;
		const parts = rel.split("/");
		const slug = parts[0];
		if (!slug || !isValidSlug(slug)) continue;
		const subdirPath = prefix ? `${prefix}${slug}` : slug;
		const existing = skillDirs.get(slug) ?? { subdirPath, hasSkillMd: false, hasScripts: false };
		if (parts.length === 2 && parts[1] === "SKILL.md") {
			existing.hasSkillMd = true;
		} else if (parts.length >= 2 && isExecutableScriptPath(parts.slice(1).join("/"))) {
			existing.hasScripts = true;
		}
		skillDirs.set(slug, existing);
	}
	const entries: SkillCatalogEntry[] = [];
	for (const [slug, info] of [...skillDirs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		if (!info.hasSkillMd) continue;
		entries.push({
			slug,
			name: slug,
			description: "",
			sourceRepo: options.sourceRepo,
			subdirPath: info.subdirPath,
			ref: options.ref ?? "main",
			...(options.commitSha ? { commitSha: options.commitSha } : {}),
			hasScripts: info.hasScripts,
			...(options.license ? { license: options.license } : {}),
		});
	}
	return entries;
}
