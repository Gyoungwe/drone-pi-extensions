import { existsSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { InstalledCapabilityMatch, StudioCarrier, StudioCheckDetails } from "./contracts.js";
import { parseSkillDocument, resolveAgentDir } from "./frontmatter.js";
import { findNativeReplacements } from "./replacements.js";

export interface StudioCheckOptions {
	agentDir?: string;
	manifestDir?: string;
}

const QUERY_STOPWORDS = new Set([
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"can",
	"do",
	"for",
	"from",
	"get",
	"has",
	"have",
	"how",
	"if",
	"in",
	"into",
	"is",
	"it",
	"its",
	"my",
	"no",
	"not",
	"of",
	"on",
	"or",
	"out",
	"per",
	"set",
	"so",
	"that",
	"the",
	"this",
	"to",
	"up",
	"use",
	"via",
	"was",
	"we",
	"will",
	"with",
]);

function tokenizeQuery(query: string): string[] {
	const parts = query
		.toLowerCase()
		.split(/[\s,.;:/\\()[\]{}"'`]+/u)
		.map((part) => part.trim())
		.filter((part) => part.length >= 2 && !QUERY_STOPWORDS.has(part));
	return [...new Set(parts)];
}

function tokenMatchesText(text: string, token: string): boolean {
	if (token.length >= 3) return text.includes(token);
	const escaped = token.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "u").test(text);
}

function matchesQuery(haystack: string, queryLower: string, tokens: string[]): boolean {
	if (tokens.length === 0) return false;
	const text = haystack.toLowerCase();
	if (queryLower.length >= 3 && text.includes(queryLower)) return true;
	if (queryLower.length === 2 && tokenMatchesText(text, queryLower)) return true;
	const required = tokens.length === 1 ? 1 : Math.max(2, Math.ceil(tokens.length * 0.5));
	let hits = 0;
	for (const token of tokens) {
		if (tokenMatchesText(text, token)) {
			hits += 1;
			if (hits >= required) return true;
		}
	}
	return false;
}

async function scanSkillsDir(
	dir: string,
	queryLower: string,
	tokens: string[],
	depth = 0,
): Promise<InstalledCapabilityMatch[]> {
	if (!existsSync(dir) || depth > 4) return [];
	const matches: InstalledCapabilityMatch[] = [];
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			matches.push(...(await scanSkillsDir(fullPath, queryLower, tokens, depth + 1)));
		} else if (entry.isFile() && entry.name === "SKILL.md") {
			const raw = await readFile(fullPath, "utf8").catch(() => "");
			if (!raw) continue;
			const parsed = parseSkillDocument(raw);
			const name = parsed.name || dir.split(/[/\\]/u).at(-1) || "skill";
			const combined = `${name} ${parsed.description}`;
			if (matchesQuery(combined, queryLower, tokens)) {
				matches.push({
					kind: "skill",
					name,
					description: parsed.description || "(no description)",
					location: fullPath,
				});
			}
		}
	}
	return matches;
}

async function scanMcpConfig(
	filePath: string,
	queryLower: string,
	tokens: string[],
): Promise<InstalledCapabilityMatch[]> {
	if (!existsSync(filePath)) return [];
	try {
		const parsed = JSON.parse(await readFile(filePath, "utf8")) as {
			mcpServers?: Record<string, { command?: string; url?: string; description?: string }>;
		};
		const servers = parsed.mcpServers ?? {};
		const matches: InstalledCapabilityMatch[] = [];
		for (const [name, config] of Object.entries(servers)) {
			const desc = config.description ?? config.url ?? config.command ?? "MCP server";
			if (matchesQuery(`${name} ${desc}`, queryLower, tokens)) {
				matches.push({ kind: "mcp", name, description: desc, location: filePath });
			}
		}
		return matches;
	} catch {
		return [];
	}
}

async function scanSettingsPackages(
	filePath: string,
	queryLower: string,
	tokens: string[],
): Promise<InstalledCapabilityMatch[]> {
	if (!existsSync(filePath)) return [];
	try {
		const parsed = JSON.parse(await readFile(filePath, "utf8")) as {
			packages?: Array<string | { source?: string }>;
		};
		const matches: InstalledCapabilityMatch[] = [];
		for (const entry of parsed.packages ?? []) {
			const source = typeof entry === "string" ? entry : (entry?.source ?? "");
			if (!source) continue;
			if (matchesQuery(source, queryLower, tokens)) {
				matches.push({
					kind: "package",
					name: source,
					description: "Installed Pi package",
					location: filePath,
				});
			}
		}
		return matches;
	} catch {
		return [];
	}
}

function recommendCarrier(
	query: string,
	installedMatches: InstalledCapabilityMatch[],
): { carrier: StudioCarrier; rationale: string } {
	if (installedMatches.length > 0) {
		return {
			carrier: "existing",
			rationale: `Found ${installedMatches.length} matching installed capability/capabilities; reuse or compose existing tools before authoring new code.`,
		};
	}
	const lowered = query.toLowerCase();
	if (/(?:hook|guard|intercept|pre-commit|policy|守卫|拦截|钩子)/u.test(lowered)) {
		return {
			carrier: "hook",
			rationale:
				"Event interception or policy enforcement maps cleanly to a Pi session hook (pi.on) or dual-engine repo hook.",
		};
	}
	if (/(?:mcp|python\s+server|r\s+server|long-running|cross-client|跨应用|长驻)/u.test(lowered)) {
		return {
			carrier: "mcp",
			rationale:
				"Use MCP only when an isolated Python/R runtime or cross-client server protocol is genuinely required.",
		};
	}
	if (/(?:wrap|script|cli|api|tool|extension|封装|脚本|工具|扩展)/u.test(lowered)) {
		return {
			carrier: "pi-extension",
			rationale:
				"Wrapping a local script, CLI, or typed tool works best as a lightweight pure Pi extension (.pi/extensions/<name>.ts).",
		};
	}
	return {
		carrier: "skill",
		rationale:
			"Procedural guidance, checklists, and multi-tool playbooks are cheapest and most portable as a progressive-disclosure Skill (SKILL.md <= 2KB).",
	};
}

export async function runStudioCheck(
	input: { query: string; cwd?: string; packagesToCheck?: string[] },
	options: StudioCheckOptions = {},
): Promise<StudioCheckDetails> {
	const agentDir = resolveAgentDir(options.agentDir);
	const cwd = resolve(input.cwd ?? process.cwd());
	const queryLower = input.query.trim().toLowerCase();
	const tokens = tokenizeQuery(input.query);

	const [agentSkills, projectPiSkills, projectAgentSkills, agentMcp, projectMcp, settingsPkgs, replacements] =
		await Promise.all([
			scanSkillsDir(join(agentDir, "skills"), queryLower, tokens),
			scanSkillsDir(join(cwd, ".pi", "skills"), queryLower, tokens),
			scanSkillsDir(join(cwd, ".agents", "skills"), queryLower, tokens),
			scanMcpConfig(join(agentDir, "mcp.json"), queryLower, tokens),
			scanMcpConfig(join(cwd, ".pi", "mcp.json"), queryLower, tokens),
			scanSettingsPackages(join(agentDir, "settings.json"), queryLower, tokens),
			findNativeReplacements(input.query, input.packagesToCheck ?? [], options.manifestDir),
		]);

	const rawMatches = [
		...agentSkills,
		...projectAgentSkills,
		...projectPiSkills,
		...agentMcp,
		...projectMcp,
		...settingsPkgs,
	];
	const canonicalLocations = await Promise.all(
		rawMatches.map((match) => realpath(match.location).catch(() => resolve(match.location))),
	);
	const seenLocations = new Set<string>();
	const installedMatches = rawMatches.filter((match, index) => {
		const key = `${match.kind}:${match.name}:${canonicalLocations[index]}`;
		if (seenLocations.has(key)) return false;
		seenLocations.add(key);
		return true;
	});
	const { carrier, rationale } = recommendCarrier(input.query, installedMatches);

	return {
		v: 1,
		query: input.query,
		installedMatches,
		replacements,
		recommendedCarrier: carrier,
		rationale,
	};
}

export function formatStudioCheckSummary(details: StudioCheckDetails): string {
	const lines = [
		`Recommended carrier: ${details.recommendedCarrier}`,
		`Rationale: ${details.rationale}`,
		`Installed matches (${details.installedMatches.length}):`,
		...(details.installedMatches.length > 0
			? details.installedMatches.map((m) => `- [${m.kind}] ${m.name}: ${m.description} (${m.location})`)
			: ["- none"]),
		`Native replacement suggestions (${details.replacements.length}):`,
		...(details.replacements.length > 0
			? details.replacements.map((r) => `- ${r.packageName} -> ${r.replacement} [${r.source}]`)
			: ["- none"]),
	];
	return lines.join("\n");
}
