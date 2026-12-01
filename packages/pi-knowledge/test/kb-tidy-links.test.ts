import { describe, expect, it } from "vitest";
import { tidyFrontmatter } from "../src/core/kb-tidy-frontmatter.js";
import { linkRewrites, vaultNotes } from "../src/core/kb-tidy-links.js";
import { tidyNote } from "../src/core/kb-tidy-note.js";
import { relinkEdits } from "../src/core/kb-tidy-relink.js";
import { applyEdits } from "../src/core/kb-tidy-text.js";

/** T701 re-review — link rewrites on synthetic notes that must keep the user's text intact. */

const ID = "0123456789abcdef0123456789abcdef";
const PAGE = `Notion/Page ${ID}`;
const notes = vaultNotes(["Library/A/Target.md", "Library/B/note.md", `${PAGE}.md`]);
const moves = [{ from: `${PAGE}.md`, to: "Notion/Page.md", reason: "notion-id-name" as const }];
const links = (md: string) =>
	tidyNote("Library/B/note.md", Buffer.from(md), notes, new Set(["links"])).after ?? md;
const relink = (md: string) => applyEdits(md, relinkEdits("Library/B/note.md", md, notes, moves));

describe("tidy link rewrites keep non-link text", () => {
	it("leaves pseudo-links in indented code, quoted fences and HTML comments alone", () => {
		for (const md of [
			"para\n\n    [x](../A/Target.md)\n",
			"> [!note]\n> ```\n> [x](../A/Target.md)\n> ```\n",
			"<!-- [x](../A/Target.md) [[../A/Target]] -->\n",
			"```\r\ncode\r\n```\r\n\r\nsee [x](../A/Target.md)\r\n",
		])
			expect(links(md)).toBe(md.includes("see [x]") ? md.replace("[x](../A/Target.md)", "[[Target|x]]") : md);
		const comment = `<!-- [[${PAGE}]] -->\n`;
		expect(relink(comment)).toBe(comment);
	});

	it("escapes wikilink pipes in quoted and pipe-less tables only", () => {
		expect(links("> | a | b |\n> |---|---|\n> | 1 | [x](../A/Target.md) |\n")).toBe(
			"> | a | b |\n> |---|---|\n> | 1 | [[Target\\|x]] |\n",
		);
		expect(links("a | b\n--- | ---\n1 | [x](../A/Target.md)\n")).toBe(
			"a | b\n--- | ---\n1 | [[Target\\|x]]\n",
		);
		expect(relink(`a | b\n--- | ---\n1 | [[${PAGE}]]\n`)).toBe(`a | b\n--- | ---\n1 | [[Page\\|${PAGE}]]\n`);
		expect(links("| not | a table | [x](../A/Target.md)\n")).toBe("| not | a table | [[Target|x]]\n");
	});

	it("reads escaped table pipes in existing wikilinks", () => {
		expect(links("| a | b |\n|---|---|\n| 1 | [[../A/Target\\|x]] |\n")).toBe(
			"| a | b |\n|---|---|\n| 1 | [[Target\\|x]] |\n",
		);
		expect(relink(`| a | b |\n|---|---|\n| 1 | [[${PAGE}\\|al]] |\n`)).toBe(
			"| a | b |\n|---|---|\n| 1 | [[Page\\|al]] |\n",
		);
	});

	it("does not turn escaped brackets or stray brackets into link text", () => {
		expect(links("\\[x](../A/Target.md)\n")).toBe("\\[x](../A/Target.md)\n");
		expect(links("a[i [x](../A/Target.md)\n")).toBe("a[i [[Target|x]]\n");
	});

	it("keeps headings with pipes as manual links instead of splitting the alias", () => {
		const out = linkRewrites("Library/B/note.md", "[x](../A/Target.md#a%7Cb)\n", notes);
		expect(out.edits).toEqual([]);
		expect(out.notices).toContainEqual(expect.objectContaining({ reason: "link-target-unsafe" }));
	});

	it("rewrites several links on one line with anchors, aliases and embeds", () => {
		expect(
			links("[a](../A/Target.md#S) and [[../A/Target#h|c]] and ![[../A/Target]] `[[../A/Target]]`\n"),
		).toBe("[[Target#S|a]] and [[Target#h|c]] and ![[../A/Target]] `[[../A/Target]]`\n");
	});

	it("scans very long bracket-heavy lines in linear time", () => {
		const started = Date.now();
		for (const line of ["[a", "[[a", "[[a|"]) {
			links(`${line.repeat(20000)}\n`);
			relink(`${line.repeat(20000)}\n`);
		}
		expect(Date.now() - started).toBeLessThan(2000);
	});

	it("takes a missing title from the first real heading, not a code comment", () => {
		const out = tidyFrontmatter("a.md", "---\nk: 1\n---\n```bash\n# install deps\n```\n\n# Real\n").text;
		expect(out).toBe("---\ntitle: Real\nk: 1\n---\n```bash\n# install deps\n```\n\n# Real\n");
	});
});
