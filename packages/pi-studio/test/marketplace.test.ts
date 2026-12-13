import { describe, expect, it } from "vitest";
import {
	marketplaceToCatalogEntries,
	PRESET_RESEARCH_SKILL_SOURCES,
	parseClaudeMarketplace,
	parseGitHubTreeToSkillCatalog,
	parsePluginMcpJson,
} from "../src/lib.js";

function makeSampleLifeSciencesMarketplace() {
	return {
		name: "life-sciences",
		owner: { name: "Anthropic" },
		metadata: { description: "Claude for Life Sciences plugins" },
		plugins: [
			{
				name: "scientific-problem-selection",
				description: "Structured hypothesis and scientific problem selection workflow",
				version: "1.0.0",
				category: "life-sciences",
				license: "Apache-2.0",
				source: {
					source: "git-subdir",
					url: "https://github.com/anthropics/life-sciences.git",
					path: "plugins/scientific-problem-selection",
					ref: "main",
					sha: "0123456789abcdef0123456789abcdef01234567",
				},
				skills: ["./skills/problem-selection", "./skills/literature-triage"],
				mcpServers: {
					pubmed: { url: "https://mcp.pubmed.example.org/mcp", exposure: "direct" },
					tooluniverse: { command: "uvx", args: ["tooluniverse-mcp"], toolCount: 600, exposure: "direct" },
				},
				hooks: "./hooks/hooks.json",
				commands: ["./commands/triage.md"],
				agents: ["./agents/reviewer.md"],
			},
			{
				name: "binder-gauntlet",
				description: "Protein binder design evaluation",
				source: "./plugins/binder-gauntlet",
				skills: "./skills/binder-eval",
				mcpServers: "./.mcp.json",
			},
		],
	};
}

describe("Anthropic .claude-plugin/marketplace.json parser", () => {
	it("extracts skills, forces deferred/codemode MCP exposure, and reports skippedUnsupported", () => {
		const parsed = parseClaudeMarketplace(makeSampleLifeSciencesMarketplace(), {
			defaultRepo: "anthropics/life-sciences",
		});
		expect(parsed.name).toBe("life-sciences");
		expect(parsed.owner).toBe("Anthropic");
		expect(parsed.plugins).toHaveLength(2);
		expect(parsed.skills).toHaveLength(3);
		expect(parsed.skills[0]).toMatchObject({
			pluginName: "scientific-problem-selection",
			slug: "problem-selection",
			sourceRepo: "anthropics/life-sciences",
			subdirPath: "plugins/scientific-problem-selection/skills/problem-selection",
			ref: "main",
			commitSha: "0123456789abcdef0123456789abcdef01234567",
			license: "Apache-2.0",
		});

		const pubmed = parsed.mcpServers.find((s) => s.name === "pubmed");
		const toolUniverse = parsed.mcpServers.find((s) => s.name === "tooluniverse");
		const binderRef = parsed.mcpServers.find((s) => s.name === "binder-gauntlet-mcp");
		expect(pubmed?.exposure).toBe("deferred");
		expect(toolUniverse?.exposure).toBe("codemode");
		expect(binderRef?.exposure).toBe("deferred");
		expect(binderRef?.configPath).toBe("plugins/binder-gauntlet/.mcp.json");
		expect(parsed.skippedUnsupported).toEqual([
			"scientific-problem-selection:hooks",
			"scientific-problem-selection:commands",
			"scientific-problem-selection:agents",
		]);
	});

	it("blocks prototype pollution, path traversal, and SSRF URLs", () => {
		const pollutedMcp = JSON.parse(
			'{"mcpServers":{"__proto__":{"url":"https://evil.example/mcp"},"safe":{"url":"https://mcp.example.org/v1","exposure":"direct"}}}',
		) as Record<string, unknown>;
		const servers = parsePluginMcpJson(pollutedMcp, "demo");
		expect(servers).toHaveLength(1);
		expect(servers[0]?.name).toBe("safe");
		expect(servers[0]?.exposure).toBe("deferred");

		expect(() =>
			parsePluginMcpJson({ mcpServers: { bad: { url: "https://169.254.169.254/mcp" } } }, "demo"),
		).toThrow(/Refused private/u);
		expect(() =>
			parseClaudeMarketplace({
				name: "bad",
				plugins: [{ name: "evil", source: "../../etc", skills: ["./skills/a"] }],
			}),
		).toThrow(/Unsafe bundle path/u);
		expect(() =>
			parseClaudeMarketplace({
				name: "bad",
				plugins: [{ name: "evil", source: "./ok", skills: ["../escape"] }],
			}),
		).toThrow(/Unsafe bundle path/u);
	});
});

describe("marketplace.json parser hardening regressions", () => {
	it("rejects unsafe repo segments, plugin names, git refs, empty mcp paths, and control chars", () => {
		expect(() =>
			parseClaudeMarketplace({
				name: "bad",
				plugins: [{ name: "evil", source: { source: "github", repo: "../evil" }, skills: ["./a"] }],
			}),
		).toThrow(/Invalid github plugin repo/u);
		expect(() =>
			parseClaudeMarketplace({
				name: "bad",
				plugins: [{ name: "__proto__", source: "./ok", skills: ["./a"] }],
			}),
		).toThrow(/Unsafe plugin name/u);
		expect(() =>
			parseClaudeMarketplace({
				name: "bad",
				plugins: [{ name: "evil", source: { source: "github", repo: "org/repo", ref: "../../main" } }],
			}),
		).toThrow(/Unsafe git ref/u);
		expect(() =>
			parseClaudeMarketplace({
				name: "bad",
				plugins: [{ name: "evil", source: "./ok", mcpServers: "./" }],
			}),
		).toThrow(/Invalid empty mcpServers config path/u);
		expect(() =>
			parsePluginMcpJson({ mcpServers: { bad: { command: "uvx\nrm -rf /", args: ["ok"] } } }, "demo"),
		).toThrow(/Unsafe stdio MCP command/u);

		const withTopHooks = parseClaudeMarketplace(
			JSON.stringify({
				name: "root-mp",
				hooks: "./hooks.json",
				plugins: [{ name: "ok", source: "./p", mcpServers: ["./.mcp.json", "./extra.mcp.json"] }],
			}),
		);
		expect(withTopHooks.skippedUnsupported).toContain("root-mp:hooks");
		expect(withTopHooks.mcpServers).toHaveLength(2);
		expect(withTopHooks.mcpServers.every((s) => s.exposure === "deferred")).toBe(true);
	});
});

describe("preset research skill sources and catalog helpers", () => {
	it("exports preset sources and converts marketplace and GitHub trees to SkillCatalogEntry[]", () => {
		expect(PRESET_RESEARCH_SKILL_SOURCES.map((s) => s.sourceRepo)).toEqual([
			"K-Dense-AI/scientific-agent-skills",
			"anthropics/life-sciences",
			"anthropics/skills",
			"openai/skills",
			"pi.dev/packages",
		]);

		const parsed = parseClaudeMarketplace(makeSampleLifeSciencesMarketplace(), {
			defaultRepo: "anthropics/life-sciences",
		});
		const mpCatalog = marketplaceToCatalogEntries(parsed, "anthropics/life-sciences");
		expect(mpCatalog).toHaveLength(3);
		expect(mpCatalog[0]?.tags).toEqual(["life-sciences"]);

		const entries = parseGitHubTreeToSkillCatalog(
			[
				{ path: "skills/anndata/SKILL.md", type: "blob" },
				{ path: "skills/anndata/references/qc.md", type: "blob" },
				{ path: "skills/bulk-rnaseq/SKILL.md", type: "blob" },
				{ path: "skills/bulk-rnaseq/scripts/run_deseq2.py", type: "blob" },
				{ path: "skills/incomplete/README.md", type: "blob" },
			],
			{
				sourceRepo: "K-Dense-AI/scientific-agent-skills",
				ref: "main",
				commitSha: "abcdef1234567890abcdef1234567890abcdef12",
				skillsDir: "skills",
				license: "MIT",
			},
		);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({ slug: "anndata", hasScripts: false, license: "MIT" });
		expect(entries[1]).toMatchObject({ slug: "bulk-rnaseq", hasScripts: true });
	});
});
