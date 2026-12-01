import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "../src/core/ingest-frontmatter.js";
import { topicText } from "../src/core/maintenance-topic.js";
import { internalLinks } from "../src/core/note-write.js";

/** T700 — the two defects the knowledge tidy survey found next to the health check. */
describe("maintenance topic on CRLF notes", () => {
	it("edits the existing CRLF frontmatter instead of adding a second block", () => {
		const original = "---\r\ntitle: Paper\r\n---\r\n# lora-2106-09685\r\n\r\nBody\r\n";
		const text = topicText(original, "Low-rank adaptation", "lora-2106-09685");
		expect(text.match(/^---/gmu)).toHaveLength(2);
		expect(text.startsWith('---\r\ntitle: Paper\r\ntopic: "Low-rank adaptation"\r\n---\r\n')).toBe(true);
		expect(parseFrontmatter(text).data).toMatchObject({ title: "Paper", topic: "Low-rank adaptation" });
		expect(text).toContain("# Low-rank adaptation\r\n");
	});

	it("replaces an existing topic and keeps LF notes as they were", () => {
		const crlf = topicText('---\r\ntopic: "old"\r\n---\r\nBody\r\n', "A new topic", "");
		expect(crlf).toBe('---\r\ntopic: "A new topic"\r\n---\r\nBody\r\n');
		expect(topicText("---\ntitle: x\n---\nBody\n", "Some topic", "")).toBe(
			'---\ntitle: x\ntopic: "Some topic"\n---\nBody\n',
		);
		expect(topicText("Body\r\n", "Some topic", "")).toBe('---\r\ntopic: "Some topic"\r\n---\r\n\r\nBody\r\n');
	});
});

describe("internal links", () => {
	it("does not record an attachment embed as a broken note link", () => {
		const links = internalLinks(
			"Library/Methods/a.md",
			"![[figure.png]] ![[scan.pdf|300]] [[Library/B]] ![[Library/C]]",
		);
		expect([...links].sort()).toEqual(["Library/B.md", "Library/C.md"]);
	});
});
