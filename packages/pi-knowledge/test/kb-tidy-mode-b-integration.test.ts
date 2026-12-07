import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tidyHistory } from "../src/core/kb-tidy-history.js";
import { applyAiSuggestionsToPlan, planModeBMigration } from "../src/core/kb-tidy-mode-b.js";
import {
	applyModeBMigration,
	renameCaseSafe,
	rollbackModeBMigration,
} from "../src/core/kb-tidy-mode-b-apply.js";
import { createTidyStore } from "../src/core/kb-tidy-store.js";
import { sha256 } from "../src/core/kb-tidy-text.js";

const roots: string[] = [];
afterEach(async () => {
	for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function writeTree(root: string, files: Record<string, string | Buffer>) {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		await mkdir(dirname(full), { recursive: true });
		await writeFile(full, content);
	}
}

async function hashTree(root: string): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	async function walk(dir: string, rel: string) {
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) await walk(full, nextRel);
			else if (entry.isFile()) out[nextRel] = sha256(await readFile(full));
		}
	}
	await walk(root, "");
	return out;
}

function memoryState() {
	const store = new Map<string, { value: unknown; version: string }>();
	let seq = 0;
	return {
		read: async (path: string) => store.get(path) ?? null,
		write: async (path: string, value: unknown, _expectedVersion: string | null) => {
			store.set(path, { value, version: `v${++seq}` });
		},
		remove: async (path: string, _expectedVersion: string) => {
			store.delete(path);
		},
		list: async (prefix: string) => {
			const base = prefix.endsWith("/") ? prefix : `${prefix}/`;
			return [...store.keys()].filter((key) => key.startsWith(base)).map((key) => key.slice(base.length));
		},
	};
}

function buildSampleVaultFiles(): Record<string, string | Buffer> {
	const files: Record<string, string | Buffer> = {
		"Home.md": '# My Research\n```dataview\nTABLE status FROM "10-Projects/10.14 基因家族run5"\n```\n',
		"wiki/domains/Haplodiploidy.md": "---\ntype: concept\n---\n# Haplodiploidy\nCore evolutionary concept.\n",
		"wiki/map.canvas": JSON.stringify({
			nodes: [
				{ id: "1", type: "file", file: "wiki/domains/Haplodiploidy.md", x: 0, y: 0, width: 200, height: 100 },
				{
					id: "2",
					type: "file",
					file: "10-Projects/10.14 基因家族run5/run5/tree.nwk",
					x: 300,
					y: 0,
					width: 200,
					height: 100,
				},
			],
			edges: [],
		}),
		"10-Projects/10.14 基因家族run5/Summary.md":
			"# Summary\nSee [[wiki/domains/Haplodiploidy|Haplodiploidy]] and ![fig](fig1.png).\n",
		"10-Projects/10.14 基因家族run5/fig1.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
		"10-Projects/10.14 基因家族run5/small.tsv": "gene\tpval\ng1\t0.01\n",
		"10-Projects/10.14 基因家族run5/huge.tsv": Buffer.alloc(6 * 1024 * 1024, "a"),
		"10-Projects/10.14 基因家族run5/run5/seq1.fasta": ">a\nATGC\n",
		"10-Projects/10.14 基因家族run5/run5/seq2.fasta": ">b\nATGC\n",
		"10-Projects/10.14 基因家族run5/run5/tree.nwk": "(a,b);",
		"10-Projects/10.14 基因家族run5/run5/summary.csv": "a,b\n1,2\n",
		"claude-obsidian/plugin.js": "console.log('tool');\n",
		"loose-note.md": "# Loose Idea\nAn untagged scratch note.\n",
	};
	for (let i = 0; i < 210; i++)
		files[`10-Projects/10.14 基因家族run5/dense_batch/item_${i}.txt`] = `row ${i}\n`;
	return files;
}

describe("Mode B end-to-end copy migration, compute skip, history & rollback", () => {
	it("skips high-density compute dirs, registers external sources, keeps source 0-byte changed, and supports rollback", async () => {
		const root = await mkdtemp(join(tmpdir(), "mode-b-e2e-"));
		roots.push(root);
		const source = join(root, "source-vault");
		const target = join(root, "target-vault");

		await writeTree(source, buildSampleVaultFiles());
		const beforeSourceHashes = await hashTree(source);

		const plan = await planModeBMigration({ sourceVaultRoot: source, targetVaultRoot: target });
		expect(plan.projectSlugs["10.14 基因家族run5"]).toBe("gene-family-run5");
		expect(plan.computeRuns.length).toBe(2);
		expect(plan.externalSources.some((s) => s.name === "claude-obsidian")).toBe(true);
		expect(plan.skippedSummary.oversizedTables).toBe(1);
		expect(plan.aiClassifyCandidates.some((c) => c.path === "loose-note.md")).toBe(true);

		const refined = applyAiSuggestionsToPlan(plan, [
			{ path: "loose-note.md", targetDir: "Wiki", type: "concept", summary: "Refined concept note" },
		]);
		expect(refined.items.find((i) => i.sourceRelPath === "loose-note.md")?.targetRelPath).toBe(
			"Wiki/loose-note.md",
		);

		const tidyStore = createTidyStore(memoryState(), "vault-test");
		const result = await applyModeBMigration(refined, { store: tidyStore, project: null });
		expect(result.errors).toEqual([]);
		expect(result.generatedRuns).toBe(2);
		expect(result.copiedAttachments).toBe(2);

		const readme = await readFile(join(target, "Projects/gene-family-run5/README.md"), "utf8");
		expect(readme).toContain("<!-- pi-agent:managed:start -->");
		expect(readme).toContain("## Human review");
		expect(readme).toContain("file://");
		expect(await readFile(join(target, "Indexes/External-Sources.md"), "utf8")).toContain("claude-obsidian");

		const canvas = JSON.parse(await readFile(join(target, "Wiki/map.canvas"), "utf8"));
		expect(canvas.nodes[0].file).toBe("Wiki/Haplodiploidy.md");
		expect(canvas.nodes[1].file).toMatch(/^file:\/\//);

		expect(await hashTree(source)).toEqual(beforeSourceHashes);
		const batches = await tidyHistory(tidyStore, null);
		expect(batches.length).toBe(1);
		expect(batches[0]?.id).toBe(result.batchId);

		const rolled = await rollbackModeBMigration(result.batchId, tidyStore);
		expect(rolled.removed).toBeGreaterThan(0);
		await expect(stat(join(target, "Home.md"))).rejects.toThrow();
	});

	it("supports subDirs subset trial runs and macOS case-safe 2-step rename", async () => {
		const root = await mkdtemp(join(tmpdir(), "mode-b-sub-"));
		roots.push(root);
		const source = join(root, "src");
		const target = join(root, "dst");
		await writeTree(source, {
			"wiki/a.md": "# A\n",
			"40-Journal/2026-06-01.md": "# Daily\n",
		});

		const plan = await planModeBMigration({
			sourceVaultRoot: source,
			targetVaultRoot: target,
			subDirs: ["wiki"],
		});
		expect(plan.items.map((i) => i.sourceRelPath)).toEqual(["wiki/a.md"]);

		// macOS case-safe 2-step rename
		const lowerDir = join(root, "wiki");
		const upperDir = join(root, "Wiki");
		await mkdir(lowerDir);
		await writeFile(join(lowerDir, "note.md"), "# Note\n");
		await renameCaseSafe(lowerDir, upperDir);
		const entries = await readdir(root);
		expect(entries).toContain("Wiki");
		expect(await readFile(join(upperDir, "note.md"), "utf8")).toBe("# Note\n");
	});
});
