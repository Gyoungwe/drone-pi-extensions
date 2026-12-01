import { describe, expect, it } from "vitest";
import type { KnowledgeIndexFiles } from "../src/core/index-runtime-ports.js";
import { runHealthCheck } from "../src/core/kb-health.js";
import type { TidyMove, TidyPlan } from "../src/core/kb-tidy-catalog.js";
import { vaultNotes } from "../src/core/kb-tidy-links.js";
import { runTidyPlan } from "../src/core/kb-tidy-plan.js";
import { createRelinker, planRelinks } from "../src/core/kb-tidy-relink.js";
import { applyEdits } from "../src/core/kb-tidy-text.js";
import { onlyLinkSpans } from "../src/core/kb-tidy-verify.js";

/** T701 — moves never leave a broken link, and Logseq properties never touch an Obsidian Vault. Synthetic notes only. */

const ID = "0123456789abcdef0123456789abcdef";
const PAGE = `Notion/Page ${ID}`;
const MOVES: TidyMove[] = [
	{ from: `${PAGE}.md`, to: "Notion/Page.md", reason: "notion-id-name" },
	{ from: PAGE, to: "Notion/Page", reason: "notion-id-name" },
	{ from: "pages/a%2Fb.md", to: "pages/a/b.md", reason: "logseq-namespace" },
];
const FILES = vaultNotes([
	`${PAGE}.md`,
	`${PAGE}/img.png`,
	`${PAGE}/doc.pdf`,
	"Library/B/note.md",
	"pages/a%2Fb.md",
	"assets/x.png",
]);
const relinked = (path: string, text: string, moves = MOVES) => {
	const { edits, blocked } = createRelinker(FILES, moves)(path, text);
	expect(onlyLinkSpans(text, applyEdits(text, edits), edits)).toBeNull();
	return { text: applyEdits(text, edits), blocked };
};

function memoryFiles(vault: Record<string, string>): KnowledgeIndexFiles {
	const list = async (directory: string) => {
		const prefix = directory ? `${directory}/` : "";
		const names = new Map<string, "file" | "directory">();
		for (const path of Object.keys(vault).filter((key) => key.startsWith(prefix))) {
			const [name = "", ...rest] = path.slice(prefix.length).split("/");
			names.set(name, rest.length > 0 ? "directory" : "file");
		}
		return [...names].map(([name, kind]) => ({ name, kind }));
	};
	const readBytes = async (path: string) => Buffer.from(vault[path] ?? "");
	const read = async () => {
		throw new Error("unused");
	};
	return { inspect: async () => ({ signature: "x" }), read, readBytes, list, watch: null };
}
const plan = async (vault: Record<string, string>, categories?: string[], project: string | null = null) =>
	(await runTidyPlan({ files: memoryFiles(vault), revision: 1 }, { project, categories })) as TidyPlan;

describe("moves keep every link", () => {
	it("rewrites .md wikilinks, attachment embeds, Markdown images and HTML src with the move", () => {
		const note = [
			`[[${PAGE}.md]] [[Page ${ID}.md|x]] ![[${PAGE}/img.png|300]] ![[img.png]]`,
			`| a | b |\n|---|---|\n| 1 | [[${PAGE}/doc.pdf]] |`,
			`[pdf](../../Notion/Page%20${ID}/doc.pdf) ![i](<../../${PAGE}/img.png>) [web](https://x.org/a.png)`,
			`<img src="../../Notion/Page%20${ID}/img.png" width="300"> <!-- <img src="../../${PAGE}/img.png"> -->`,
			"",
		].join("\n");
		expect(relinked("Library/B/note.md", note)).toEqual({
			text: [
				`[[Page|${PAGE}.md]] [[Page|x]] ![[img.png|300]] ![[img.png]]`,
				`| a | b |\n|---|---|\n| 1 | [[doc.pdf\\|${PAGE}/doc.pdf]] |`,
				"[pdf](../../Notion/Page/doc.pdf) ![i](<../../Notion/Page/img.png>) [web](https://x.org/a.png)",
				`<img src="../../Notion/Page/img.png" width="300"> <!-- <img src="../../${PAGE}/img.png"> -->`,
				"",
			].join("\n"),
			blocked: [],
		});
	});

	it("follows the moved note's own relative attachment links", () => {
		expect(relinked("pages/a%2Fb.md", "![x](../assets/x.png) ![](/assets/x.png)\n").text).toBe(
			"![x](../../assets/x.png) ![](/assets/x.png)\n",
		);
		expect(relinked(`${PAGE}.md`, `![](Page%20${ID}/img.png)\n`).text).toBe("![](Page/img.png)\n");
	});

	it("holds back a move whose link no edit or no editable note can follow", () => {
		const files = vaultNotes(["Page.md", `Page ${ID}.md`, "Library/B/note.md"]);
		const rootMove: TidyMove = { from: `Page ${ID}.md`, to: "Root/Page.md", reason: "notion-id-name" };
		const toRoot: TidyMove = { from: `Page ${ID}.md`, to: `P ${ID}.md`, reason: "notion-id-name" };
		const texts = new Map([["Library/B/note.md", { text: `[[Page ${ID}]]\n`, hash: "h" }]]);
		const unreadable = { listed: [], hidden: 0 };
		expect(planRelinks(files, [toRoot], { texts, scans: new Map(), unreadable })).toMatchObject({
			moves: [],
			notices: [{ path: `Page ${ID}.md`, reason: "move-breaks-links", detail: "Library/B/note.md" }],
		});
		const scans = new Map([["Projects/beta/x.md", { text: `[[Page ${ID}]]\n`, listed: false }]]);
		const outside = planRelinks(files, [rootMove], { texts: new Map(), scans, unreadable });
		expect(outside).toMatchObject({ moves: [], notices: [{ detail: "1 outside this project" }] });
		expect(JSON.stringify(outside)).not.toContain("Projects/beta");
		const blind = { listed: ["Library/gbk.md"], hidden: 0 };
		expect(planRelinks(files, [rootMove], { texts, scans: new Map(), unreadable: blind })).toMatchObject({
			moves: [],
			notices: [{ reason: "links-unverifiable", detail: "Library/gbk.md" }],
		});
	});

	it("plans only the moves no other project's note links into, without naming that note", async () => {
		const vault = {
			[`${PAGE}.md`]: "# Page\n",
			[`${PAGE}/img.png`]: "png",
			"Library/a.md": `[[${PAGE}]] ![](../${encodeURI(PAGE)}/img.png)\n`,
			"Projects/beta/b.md": `![[${PAGE}/img.png]]\n`,
		};
		const result = await plan(vault, ["moves"]);
		expect(result.moveList).toEqual([{ from: `${PAGE}.md`, to: "Notion/Page.md", reason: "notion-id-name" }]);
		expect(result.relinks.map((item) => item.path)).toEqual(["Library/a.md"]);
		expect(result.manualList).toContainEqual(
			expect.objectContaining({ path: PAGE, reason: "move-breaks-links", detail: "1 outside this project" }),
		);
		expect(JSON.stringify(result)).not.toContain("Projects/beta");
	});
});

describe("Logseq properties only in a Logseq graph", () => {
	const dataview = "Status:: done\nDue:: 2026-12-01\n\n# Task\n";

	it("leaves Dataview inline fields of an Obsidian Vault alone, even when asked", async () => {
		const result = await plan({ "Library/task.md": dataview }, ["logseq", "frontmatter", "links"]);
		expect(result.available).not.toContain("logseq");
		expect(result.categories).toEqual(["frontmatter", "links"]);
		expect(result.changes).toEqual([]);
		expect((await plan({ "Library/task.md": dataview })).changes).toEqual([]);
	});

	it("reports key:: value as Logseq properties only in a Logseq graph", async () => {
		const health = (vault: Record<string, string>) =>
			runHealthCheck({ files: memoryFiles(vault), revision: 1, problems: new Map() }, {});
		const obsidian = await health({ "Library/task.md": dataview });
		expect(obsidian.reasons["logseq-properties"]).toBeUndefined();
		const graph = await health({ "logseq/config.edn": "{}", "pages/task.md": dataview });
		expect(graph.reasons["logseq-properties"]).toBe(1);
	});

	it("offers the category in a Logseq graph, unchecked by default", async () => {
		const graph = { "logseq/config.edn": "{}", "pages/p.md": "tags:: a\n\n- body\n" };
		const byDefault = await plan(graph);
		expect(byDefault.available).toContain("logseq");
		expect(byDefault.categories).not.toContain("logseq");
		expect(byDefault.counts.logseq).toBe(0);
		const asked = await plan(graph, ["logseq"]);
		expect(asked.changes.map((item) => item.after)).toEqual(["---\ntags: [a]\n---\n- body\n"]);
		const journals = await plan({ "pages/p.md": "x\n", "journals/2026_12_01.md": "y\n" });
		expect(journals.available).toContain("logseq");
	});
});
