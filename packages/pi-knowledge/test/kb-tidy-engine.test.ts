import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKnowledgeIndexRuntime } from "../src/core/index-runtime.js";
import { createLocalKnowledgeIndexFiles } from "../src/core/index-runtime-local.js";
import type { KnowledgeIndexTransport } from "../src/core/index-runtime-ports.js";
import type { TidyPlan } from "../src/core/kb-tidy-catalog.js";
import { vaultNotes } from "../src/core/kb-tidy-links.js";
import { tidyLogseqProperties } from "../src/core/kb-tidy-logseq.js";
import { TIDY_STAGES, type TidyStage, tidyNote } from "../src/core/kb-tidy-note.js";
import { runTidyPlan } from "../src/core/kb-tidy-plan.js";
import { relinkEdits } from "../src/core/kb-tidy-relink.js";
import { applyEdits } from "../src/core/kb-tidy-text.js";
import { onlyLinkSpans } from "../src/core/kb-tidy-verify.js";

/**
 * T701 — the tidy engine on a synthetic Vault with Obsidian, Logseq and Notion samples (GBK, CRLF,
 * mixed line endings, callouts, math, image embeds, tables and Obsidian comments). No real Vault.
 */

const GBK = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xca, 0xbc, 0xc7]); // 中文笔记
const NOTION = "0123456789abcdef0123456789abcdef";
const RICH_BODY = [
	"# 质控笔记",
	"",
	"> [!warning] 注意",
	"> 阈值 $n_{genes} > 200$",
	"",
	"![[figs/umap plot.png|300]]",
	"%% 私人注释 [x](Library/A/Target.md) %%",
	"",
	"| a | b |",
	"|---|---|",
	"| 1 | 2 |",
	"",
	"$$",
	"x_1 = [y](Library/A/Target.md)",
	"$$",
	"",
	"```",
	"[code](Library/A/Target.md)",
	"```",
	"",
	"See [目标](../A/Target.md) and [web](https://example.org/a.md).",
	"",
].join("\n");

const VAULT: Record<string, string | Buffer> = {
	"Library/A/Target.md": "# Target\n",
	"Library/A/Shared Name.md": "# Shared A\n",
	"Library/B/Shared Name.md": "# Shared B\n",
	"Library/B/rich.md": `---\n# 用户注释\nTitle: 单细胞 质控\nTags: "#qc, #scRNA, #qc"\nalias: [x, x, y]\ncustom_field: 保留\n---\n${RICH_BODY}`,
	"Library/C/broken.md": "---\ntitle: a: b\ntags:\n\t- x\n---\n# Broken\n\nbody\n",
	"Library/C/hash-tags.md": "---\ntags: #a #b\n---\n# Hash\n",
	"Library/C/block-tags.md":
		"---\nTags:\n  - a\n  - '#a'\n  - b\nAlias: q\naliases: [r] # 保留\nnext: 1\n---\n# Block\n",
	"Library/C/untitled-fm.md": "---\nkey: 1\n---\n# Heading Title\n\ntext\n",
	"Library/C/unclosed.md": "---\ntitle: x\n# Body\n",
	"Library/C/gbk.md": Buffer.concat([
		Buffer.from("# "),
		...Array(12).fill(Buffer.concat([GBK, Buffer.from(" line\n")])),
	]),
	"Library/C/bom.md": "\uFEFF# Bom\n\ntext\n",
	"Library/C/crlf.md": "# Crlf\r\n\r\nbody\r\n",
	"Library/C/mixed.md": "# Mixed\r\n\r\nline\nline\r\nend\r\n",
	"Library/C/format.md": "# Format   \n\n\n\ntext   \n> [!note] 提示\n> - item\n## Next\npara\n#tag line\n",
	"pages/proj%2Fsub.md":
		"title:: 子页\ntags:: alpha, [[beta gamma]]\nalias:: sub\ncustom:: 值\n\n- body [[proj/sub]]\n",
	"pages/links.md": "- see [[proj/sub]] and [[../pages/proj%2Fsub|rel]]\n",
	[`Notion/Page ${NOTION}.md`]: `# Page\n\nGo to [Child](Page%20${NOTION}/Child%20${"f".repeat(32)}.md) and [missing](Nope%20${NOTION}.md)\n`,
	[`Notion/Page ${NOTION}/Child ${"f".repeat(32)}.md`]: "# Child\n",
	"wiki/lower.md": "# Lower\n",
	"Projects/My Project/hidden.md": "# Hidden\n",
	"Library/D/points-to-notion.md": `[[Notion/Page ${NOTION}]]\n`,
};

const fixture = { vault: "" };
const files = () => createLocalKnowledgeIndexFiles(fixture.vault);
const plan = async (categories?: string[], project: string | null = null) =>
	(await runTidyPlan(
		{ files: files(), revision: 7 },
		{ project, ...(categories ? { categories } : {}) },
	)) as TidyPlan;
const change = (result: TidyPlan, path: string) => result.changes.find((item) => item.path === path);

beforeAll(async () => {
	fixture.vault = await realpath(await mkdtemp(join(tmpdir(), "drone-tidy-")));
	for (const [path, content] of Object.entries(VAULT)) {
		await mkdir(dirname(join(fixture.vault, path)), { recursive: true });
		await writeFile(join(fixture.vault, path), content);
	}
});
afterAll(async () => rm(fixture.vault, { recursive: true, force: true }));

describe("tidy plan", () => {
	it("fixes Obsidian frontmatter fields in place without Drone-only fields", async () => {
		const result = await plan(["frontmatter"]);
		const rich = change(result, "Library/B/rich.md");
		expect(rich?.after).toContain(
			"# 用户注释\ntitle: 单细胞 质控\ntags: [qc, scRNA]\naliases: [x, y]\ncustom_field: 保留\n",
		);
		expect(rich?.after.endsWith(RICH_BODY)).toBe(true);
		expect(rich?.after).not.toMatch(/^(?:schema|type|project|status):/mu);
		expect(change(result, "Library/C/broken.md")?.after).toContain('title: "a: b"\ntags:\n  - x\n');
		expect(change(result, "Library/C/hash-tags.md")?.after).toContain("tags: [a, b]");
		expect(change(result, "Library/C/block-tags.md")?.after).toBe(
			"---\ntitle: Block\ntags:\n  - a\n  - b\naliases: [q, r]\nnext: 1\n---\n# Block\n",
		);
		expect(change(result, "Library/C/untitled-fm.md")?.after).toBe(
			"---\ntitle: Heading Title\nkey: 1\n---\n# Heading Title\n\ntext\n",
		);
		expect(result.manualList).toContainEqual(
			expect.objectContaining({ path: "Library/C/unclosed.md", reason: "frontmatter-unclosed" }),
		);
		expect(rich?.diff).toContain("-Title: 单细胞 质控");
		expect(result.counts.frontmatter).toBe(5);
	});
});

describe("tidy plan: encoding, links and Logseq", () => {
	it("converts encodings, drops BOMs and unifies only mixed line endings", async () => {
		const result = await plan(["encoding"]);
		const gbk = change(result, "Library/C/gbk.md");
		expect(gbk?.encoding).toBe("GB18030");
		expect(gbk?.after.startsWith("# 中文笔记 line\n")).toBe(true);
		expect(change(result, "Library/C/bom.md")?.after).toBe("# Bom\n\ntext\n");
		expect(change(result, "Library/C/mixed.md")?.after).toBe("# Mixed\r\n\r\nline\r\nline\r\nend\r\n");
		expect(change(result, "Library/C/crlf.md")).toBeUndefined();
	});

	it("rewrites link tokens only and keeps callouts, math, embeds, tables and comments", async () => {
		const result = await plan(["links"]);
		const rich = change(result, "Library/B/rich.md");
		expect(rich?.after).toBe(
			VAULT["Library/B/rich.md"]?.toString().replace("[目标](../A/Target.md)", "[[Target|目标]]"),
		);
		const notion = change(result, `Notion/Page ${NOTION}.md`);
		expect(notion?.after).toContain(`[[Child ${"f".repeat(32)}|Child]]`);
		expect(result.manualList).toContainEqual(
			expect.objectContaining({ path: `Notion/Page ${NOTION}.md`, reason: "link-unresolved" }),
		);
		expect(change(result, "pages/links.md")?.after).toBe(
			"- see [[proj%2Fsub|proj/sub]] and [[proj%2Fsub|rel]]\n",
		);
	});

	it("moves a Logseq property block into frontmatter", async () => {
		const result = await plan(["logseq"]);
		expect(change(result, "pages/proj%2Fsub.md")?.after).toBe(
			'---\ntitle: 子页\ntags: [alpha, "beta gamma"]\naliases: [sub]\ncustom: 值\n---\n- body [[proj/sub]]\n',
		);
	});
});

describe("tidy plan: formatting, moves and determinism", () => {
	it("keeps formatting opt-in and whitespace-only", async () => {
		expect((await plan()).categories).not.toContain("format");
		const result = await plan(["format"]);
		expect(change(result, "Library/C/format.md")?.after).toBe(
			"# Format\n\ntext\n> [!note] 提示\n> - item\n## Next\n\npara\n#tag line\n",
		);
		expect(change(result, "Library/B/rich.md")).toBeUndefined();
	});

	it("lists moves and the link edits that depend on them", async () => {
		const result = await plan(["moves"]);
		expect(result.moveList).toEqual([
			{ from: "wiki", to: "Wiki", reason: "reserved-case" },
			{ from: `Notion/Page ${NOTION}`, to: "Notion/Page", reason: "notion-id-name" },
			{ from: `Notion/Page ${NOTION}.md`, to: "Notion/Page.md", reason: "notion-id-name" },
			{ from: "Projects/My Project", to: "Projects/my-project", reason: "project-folder" },
			{ from: "pages/proj%2Fsub.md", to: "pages/proj/sub.md", reason: "logseq-namespace" },
		]);
		const relink = result.relinks.find((item) => item.path === "Library/D/points-to-notion.md");
		expect(relink?.edits).toEqual([
			expect.objectContaining({ text: `[[Page|Notion/Page ${NOTION}]]`, moves: [2] }),
		]);
		expect(result.manualList).toContainEqual(expect.objectContaining({ reason: "nested-move-later" }));
	});

	it("is deterministic for the same Vault and categories", async () => {
		const [first, second] = [await plan(), await plan()];
		expect(second.id).toBe(first.id);
		expect((await plan(["frontmatter"])).id).not.toBe(first.id);
	});
});

describe("tidy plan through the index runtime", () => {
	it("serves the same plan as the direct pass, with only the summary for a read-only caller", async () => {
		const pending = new Map<number, (message: { result?: unknown; error?: string }) => void>();
		let receive: Parameters<KnowledgeIndexTransport["onMessage"]>[0] | null = null;
		const runtime = await createKnowledgeIndexRuntime(
			{ database: join(fixture.vault, ".state", "index.sqlite"), backgroundReconcile: false },
			{ ...files(), watch: null },
			{
				onMessage: (handler) => {
					receive = handler;
				},
				close: () => undefined,
				send: (message: { id?: number; result?: unknown; error?: string }) =>
					message.id !== undefined && pending.get(message.id)?.(message),
			},
		);
		const request = async (id: number, args: Record<string, unknown>) => {
			const answer = new Promise<{ result?: unknown; error?: string }>((resolve) => pending.set(id, resolve));
			await receive?.({ id, op: "tidyPlan", args });
			return answer;
		};
		try {
			const full = await request(1, { project: null, categories: ["encoding"] });
			expect((full.result as TidyPlan).id).toBe((await plan(["encoding"])).id);
			const summary = await request(2, { project: null, categories: ["encoding"], summaryOnly: true });
			expect(summary.result).toMatchObject({ id: (full.result as TidyPlan).id, schema: "knowledge-tidy/1" });
			expect(summary.result).not.toHaveProperty("changes");
			expect((await request(3, { categories: ["nope"] })).error).toMatch(/Unknown tidy category/u);
		} finally {
			await runtime.close();
		}
	});
});

describe("tidy invariants", () => {
	const notes = vaultNotes(["Library/A/Target.md", "Library/B/note.md"]);
	const bytes = Buffer.from("---\ntags: [a, a]\n---\n# Note\n\nbody [t](../A/Target.md)\n");
	/** A faulty stage that also appends a line to the body. */
	const leaky = (category: TidyStage["category"]): TidyStage[] =>
		TIDY_STAGES.map((stage) =>
			stage.category !== category
				? stage
				: {
						category,
						run(path, text, vault) {
							const out = stage.run(path, text, vault);
							return { ...out, text: `${out.text}leak\n` };
						},
					},
		);

	it("rejects a frontmatter rewrite that changes the body hash", () => {
		const result = tidyNote(
			"Library/B/note.md",
			bytes,
			notes,
			new Set(["frontmatter"]),
			leaky("frontmatter"),
		);
		expect(result.skipped).toEqual(
			expect.objectContaining({ reason: "invariant-violated", detail: "body-hash-changed" }),
		);
		expect(result.after).toBeNull();
		expect(tidyNote("Library/B/note.md", bytes, notes, new Set(["frontmatter"])).after).toContain(
			"tags: [a]",
		);
	});

	it("rejects a link rewrite that touches text outside the link", () => {
		const result = tidyNote("Library/B/note.md", bytes, notes, new Set(["links"]), leaky("links"));
		expect(result.skipped).toEqual(
			expect.objectContaining({ reason: "invariant-violated", detail: "text-outside-links-changed" }),
		);
		expect(tidyNote("Library/B/note.md", bytes, notes, new Set(["links"])).after).toContain(
			"body [[Target|t]]",
		);
	});
});

describe("tidy edge-case hardening", () => {
	const notes = vaultNotes(["Library/A/Target.md", "Library/B/note.md", `Notion/Page ${NOTION}.md`]);
	const moves = [
		{ from: `Notion/Page ${NOTION}.md`, to: "Notion/Page.md", reason: "notion-id-name" as const },
	];

	it("escapes wikilink pipes inside Markdown tables and preserves block IDs", () => {
		const md = "| col | link |\n|---|---|\n| 1 | [目标](../A/Target.md) |\n\nParagraph ^blk-1\n";
		const out = tidyNote("Library/B/note.md", Buffer.from(md), notes, new Set(["links"]));
		expect(out.after).toBe("| col | link |\n|---|---|\n| 1 | [[Target\\|目标]] |\n\nParagraph ^blk-1\n");
		const tbl = `| a | b |\n|---|---|\n| 1 | [[Notion/Page ${NOTION}]] |\n`;
		const edits = relinkEdits("Library/B/note.md", tbl, notes, moves);
		expect(applyEdits(tbl, edits)).toBe(`| a | b |\n|---|---|\n| 1 | [[Page\\|Notion/Page ${NOTION}]] |\n`);
	});

	it("rejects link edits inside protected ranges and avoids overlapping relink edits", () => {
		const fenced = "```\n[x](../A/Target.md)\n```\n";
		const start = fenced.indexOf("[x]");
		const badEdit = { start, end: start + "[x](../A/Target.md)".length, text: "[[Target|x]]" };
		expect(onlyLinkSpans(fenced, applyEdits(fenced, [badEdit]), [badEdit])).toBe("edit-in-protected-range");
		const nested = `See [ref [[Notion/Page ${NOTION}]]](../../Notion/Page%20${NOTION}.md)\n`;
		const edits = relinkEdits("Library/B/note.md", nested, notes, moves);
		expect(onlyLinkSpans(nested, applyEdits(nested, edits), edits)).toBeNull();
	});

	it("reports duplicate mapped Logseq properties as conflict instead of emitting duplicate YAML keys", () => {
		const res = tidyLogseqProperties("pages/dup.md", "alias:: foo\naliases:: bar\n\nbody\n");
		expect(res.text).toBe("alias:: foo\naliases:: bar\n\nbody\n");
		expect(res.notices).toContainEqual(expect.objectContaining({ reason: "property-conflict" }));
	});
});
