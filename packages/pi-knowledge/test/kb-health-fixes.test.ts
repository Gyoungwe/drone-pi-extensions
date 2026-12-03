import { describe, expect, it } from "vitest";
import { internalLinks } from "../src/core/note-write.js";

/** T700 — the two defects the knowledge tidy survey found next to the health check. */
describe("internal links", () => {
	it("does not record an attachment embed as a broken note link", () => {
		const links = internalLinks(
			"Library/Methods/a.md",
			"![[figure.png]] ![[scan.pdf|300]] [[Library/B]] ![[Library/C]]",
		);
		expect([...links].sort()).toEqual(["Library/B.md", "Library/C.md"]);
	});
});
