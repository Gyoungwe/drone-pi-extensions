import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runStudioCheck } from "../src/check.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("studio_check", () => {
	it("discovers installed skills, MCP servers, and packages and recommends existing", async () => {
		const root = await makeTempDir("pi-studio-check-");
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		await mkdir(join(agentDir, "skills", "rna-qc"), { recursive: true });
		await mkdir(join(projectDir, ".pi", "skills", "custom-plot"), { recursive: true });
		await writeFile(
			join(agentDir, "skills", "rna-qc", "SKILL.md"),
			"---\nname: rna-qc\ndescription: Quality control for bulk RNA-seq fastq files\n---\n# RNA QC\n",
		);
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { zotero: { command: "npx", description: "Zotero library MCP" } } }),
		);
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({ packages: ["npm:@gyoungwe/pi-lab-tools"] }),
		);

		const res = await runStudioCheck(
			{ query: "RNA-seq quality control", cwd: projectDir, packagesToCheck: ["node-fetch", "rimraf"] },
			{ agentDir, manifestDir: join(root, "no-manifests") },
		);

		expect(res.v).toBe(1);
		expect(res.recommendedCarrier).toBe("existing");
		expect(res.installedMatches.some((m) => m.kind === "skill" && m.name === "rna-qc")).toBe(true);
		expect(res.replacements.map((r) => r.packageName)).toEqual(["node-fetch", "rimraf"]);
	});

	it("loads optional local module-replacements manifests and recommends minimal carrier", async () => {
		const root = await makeTempDir("pi-studio-manifest-");
		const manifestDir = join(root, "manifests");
		await mkdir(manifestDir, { recursive: true });
		await writeFile(
			join(manifestDir, "native.json"),
			JSON.stringify({
				mappings: {
					"custom-legacy-pkg": {
						moduleName: "custom-legacy-pkg",
						replacements: [{ replacement: "Native Web Crypto API" }],
					},
				},
			}),
		);

		const res = await runStudioCheck(
			{
				query: "build an interactive dashboard checklist with custom-legacy-pkg and lodash.debounce",
				cwd: root,
				packagesToCheck: ["uuid", "chalk", "minimist"],
			},
			{ agentDir: join(root, "empty-agent"), manifestDir },
		);

		expect(res.recommendedCarrier).toBe("skill");
		const pkgNames = res.replacements.map((r) => r.packageName);
		expect(pkgNames).toContain("custom-legacy-pkg");
		expect(pkgNames).toContain("lodash.debounce");
		expect(pkgNames).toContain("uuid");
		expect(pkgNames).toContain("chalk");
		expect(pkgNames).toContain("minimist");
	});

	it("does not false-positive match installed skills on common English stopwords", async () => {
		const root = await makeTempDir("pi-studio-stopwords-");
		const agentDir = join(root, "agent");
		await mkdir(join(agentDir, "skills", "rna-qc"), { recursive: true });
		await writeFile(
			join(agentDir, "skills", "rna-qc", "SKILL.md"),
			"---\nname: rna-qc\ndescription: Quality control for bulk RNA-seq fastq files in the lab\n---\n# RNA QC\n",
		);

		const res = await runStudioCheck(
			{ query: "guide to format json in the pipeline for telemetry", cwd: root },
			{ agentDir, manifestDir: join(root, "no-manifests") },
		);

		expect(res.installedMatches).toEqual([]);
		expect(res.recommendedCarrier).not.toBe("existing");
	});
});

it("studio_check ignores pure-stopword queries", async () => {
	const root = await makeTempDir("pi-studio-stopword-only-");
	const agentDir = join(root, "agent");
	await mkdir(join(agentDir, "skills", "rna-qc"), { recursive: true });
	await writeFile(
		join(agentDir, "skills", "rna-qc", "SKILL.md"),
		"---\nname: rna-qc\ndescription: Quality control for bulk RNA-seq fastq files in the lab\n---\n# RNA QC\n",
	);
	const stopwordOnly = await runStudioCheck(
		{ query: "for", cwd: root },
		{ agentDir, manifestDir: join(root, "no-manifests") },
	);
	expect(stopwordOnly.installedMatches).toEqual([]);
});
