import { describe, expect, it } from "vitest";
import { relinkCanvas } from "../src/core/kb-tidy-canvas-relink.js";
import { classifyNoteForModeB, enrichFrontmatterGentle } from "../src/core/kb-tidy-classify.js";
import { rewriteDataviewBlocks } from "../src/core/kb-tidy-dataview.js";
import { vaultNotes } from "../src/core/kb-tidy-links.js";
import { isExcalidrawNote, tidyNote } from "../src/core/kb-tidy-note.js";
import { allocateProjectSlugs, slugifyProjectName } from "../src/core/kb-tidy-slug.js";
import {
	categoryForType,
	KNOWLEDGE_CATEGORIES,
	KNOWLEDGE_CATEGORY_DESCRIPTORS,
	noteCategory,
} from "../src/core/note-category.js";

describe("kb-tidy-slug (Chinese & mixed project names)", () => {
	it("produces clean deterministic ASCII slugs without stripping Chinese names to empty", () => {
		expect(slugifyProjectName("10.03 Mitochondrial Rate")).toBe("mitochondrial-rate");
		expect(slugifyProjectName("10.14 基因家族run5")).toBe("gene-family-run5");
		expect(slugifyProjectName("10.10 水陆梯度其他昆虫")).toBe("aquatic-terrestrial-gradient-other-insects");
		expect(slugifyProjectName("10.13 燕山—太行山脉水生昆虫")).toBe(
			"yanshan-taihang-mountains-aquatic-insects",
		);
		const unknownA = slugifyProjectName("甲课题未知");
		const unknownB = slugifyProjectName("乙课题未知");
		expect(unknownA).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
		expect(unknownB).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
		expect(unknownA).not.toBe(unknownB);
	});

	it("supports custom overrides and deterministic collision deduplication", () => {
		const map = allocateProjectSlugs(["10.01 Alpha", "10.02 Alpha", "10.03 基因家族"], {
			"10.03 基因家族": "custom-gf",
		});
		expect(map.get("10.01 Alpha")).toBe("alpha");
		expect(map.get("10.02 Alpha")).toBe("alpha-2");
		expect(map.get("10.03 基因家族")).toBe("custom-gf");
	});
});

describe("relinkCanvas (JSON Canvas 1.0)", () => {
	it("updates migrated file nodes, preserves subpath/coords/edges, and converts external files to file://", () => {
		const input = JSON.stringify(
			{
				nodes: [
					{
						id: "n1",
						type: "file",
						file: "wiki/domains/Haplodiploidy.md",
						subpath: "#Overview",
						x: 10,
						y: 20,
						width: 300,
						height: 200,
					},
					{
						id: "n2",
						type: "file",
						file: "10-Projects/10.14 基因家族run5/raw/seq.fasta",
						x: 400,
						y: 20,
						width: 300,
						height: 200,
					},
					{ id: "n3", type: "file", file: "missing/nope.md", x: 800, y: 20, width: 300, height: 200 },
					{ id: "t1", type: "text", text: "Keep me verbatim", x: 0, y: 300, width: 200, height: 100 },
				],
				edges: [{ id: "e1", fromNode: "n1", toNode: "t1" }],
			},
			null,
			2,
		);
		const pathMap = new Map([["wiki/domains/Haplodiploidy.md", "Wiki/Haplodiploidy.md"]]);
		const result = relinkCanvas("wiki/research-map.canvas", input, pathMap, {
			sourceVaultRoot: "/tmp/source-vault",
			isExternalFile: (rel) => rel === "10-Projects/10.14 基因家族run5/raw/seq.fasta",
		});

		expect(result.changed).toBe(true);
		expect(result.stats).toMatchObject({
			totalNodes: 4,
			totalFileNodes: 3,
			relinked: 1,
			externalLink: 1,
			unresolved: 1,
		});
		const parsed = JSON.parse(result.text);
		expect(parsed.nodes[0]).toMatchObject({
			id: "n1",
			file: "Wiki/Haplodiploidy.md",
			subpath: "#Overview",
			x: 10,
			y: 20,
		});
		expect(parsed.nodes[1].file).toMatch(/^file:\/\//);
		expect(parsed.nodes[2].file).toBe("missing/nope.md");
		expect(parsed.nodes[3]).toEqual({
			id: "t1",
			type: "text",
			text: "Keep me verbatim",
			x: 0,
			y: 300,
			width: 200,
			height: 100,
		});
		expect(parsed.edges).toEqual([{ id: "e1", fromNode: "n1", toNode: "t1" }]);
		expect(result.diff).toContain("Wiki/Haplodiploidy.md");
	});
});

describe("rewriteDataviewBlocks (DQL 1-to-1, 1-to-N, and dataviewjs)", () => {
	it("rewrites 1-to-1 and 1-to-N DQL FROM clauses and reports dataviewjs without modifying JS", () => {
		const note = [
			"# Dashboard",
			"```dataview",
			'TABLE status FROM "10-Projects/10.03 Mitochondrial Rate"',
			'WHERE status != "archived"',
			"```",
			"",
			"```dataview",
			'LIST FROM "30-Resources"',
			"```",
			"",
			"```dataviewjs",
			"const pages = dv.pages('\"10-Projects/10.03 Mitochondrial Rate\"');",
			"dv.list(pages.file.link);",
			"```",
		].join("\n");

		const dirMap = new Map<string, readonly string[]>([
			["10-Projects/10.03 Mitochondrial Rate", ["Projects/mitochondrial-rate"]],
			["30-Resources", ["Library/Methods", "Library/Papers"]],
		]);
		const result = rewriteDataviewBlocks("Home.md", note, dirMap);

		expect(result.changed).toBe(true);
		expect(result.dqlBlocks).toBe(2);
		expect(result.dataviewJsBlocks).toBe(1);
		expect(result.text).toContain('FROM "Projects/mitochondrial-rate"');
		expect(result.text).toContain('FROM ("Library/Methods" OR "Library/Papers")');
		// dataviewjs block must be byte-for-byte untouched
		expect(result.text).toContain("const pages = dv.pages('\"10-Projects/10.03 Mitochondrial Rate\"');");
		expect(result.rewrites.some((r) => r.kind === "dql-1to1" && !r.needsReview)).toBe(true);
		expect(result.rewrites.some((r) => r.kind === "dql-1toN" && r.needsReview)).toBe(true);
		expect(result.manualReviewItems.some((m) => m.kind === "dataviewjs" && m.line === 12)).toBe(true);
		expect(result.manualReviewItems.some((m) => m.kind === "dql-1toN" && m.line === 8)).toBe(true);
	});
});

describe("gentle frontmatter enrichment & excalidraw guard", () => {
	it("preserves custom YAML keys and comments while adding missing drone-note/1 fields", () => {
		const raw = [
			"---",
			"# author comment",
			"title: CTAB Protocol",
			"custom_lab_id: LAB-42",
			"type: protocol",
			"status: confirmed",
			"---",
			"# CTAB Protocol",
			"Standard DNA extraction procedure for insect tissue.",
		].join("\n");

		const cls = classifyNoteForModeB("20-Areas/20.10 Lab Protocols/CTAB.md", raw, new Map());
		expect(cls.type).toBe("method");
		expect(cls.targetDir).toBe("Library/Methods");
		expect(cls.status).toBe("verified");

		const enriched = enrichFrontmatterGentle(raw, {
			type: cls.type,
			noteClass: cls.noteClass,
			project: cls.project,
			status: cls.status,
			summary: cls.summary,
		});
		expect(enriched).toContain("# author comment");
		expect(enriched).toContain("custom_lab_id: LAB-42");
		expect(enriched).toContain("class: knowledge");
		expect(enriched).toContain("project: shared");
		expect(enriched).toContain("summary:");
	});

	it("never runs markdownlint format rewrites on excalidraw-plugin notes", () => {
		const raw = [
			"---",
			"excalidraw-plugin: parsed",
			"---",
			"# Drawing   ",
			"",
			"",
			"```compressed-json",
			"N4IgLgngDgpiBcIYA8DGBzAdgVzgEwA==   ",
			"```",
		].join("\n");
		expect(isExcalidrawNote(raw)).toBe(true);
		const out = tidyNote(
			"Wiki/diagram.excalidraw.md",
			Buffer.from(raw, "utf8"),
			vaultNotes(["Wiki/diagram.excalidraw.md"]),
			new Set(["format"]),
		);
		expect(out.after).toBeNull();
	});
});

describe("unified note-category taxonomy", () => {
	it("maps all drone-note/1 types to explicit categories instead of other", () => {
		expect(KNOWLEDGE_CATEGORIES).toContain("wiki");
		expect(KNOWLEDGE_CATEGORIES).toContain("dataset");
		expect(KNOWLEDGE_CATEGORIES).toContain("run");
		expect(KNOWLEDGE_CATEGORIES).toContain("journal");
		expect(KNOWLEDGE_CATEGORIES).toContain("inbox");
		expect(KNOWLEDGE_CATEGORY_DESCRIPTORS.length).toBe(KNOWLEDGE_CATEGORIES.length);
		expect(categoryForType("concept")).toBe("wiki");
		expect(categoryForType("entity")).toBe("wiki");
		expect(categoryForType("dataset")).toBe("dataset");
		expect(categoryForType("run")).toBe("run");
		expect(categoryForType("protocol")).toBe("method");
		expect(categoryForType("script")).toBe("software");
		expect(noteCategory({ path: "Projects/alpha/Runs/run5.md", body: "---\nclass: run-result\n---\n" })).toBe(
			"run",
		);
	});
});
