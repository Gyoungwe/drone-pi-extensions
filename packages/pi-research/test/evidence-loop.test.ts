import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { citationUri, pageRange } from "../src/evidence-loop.js";
import { fakePi } from "./fake-pi.js";

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function workspace() {
	const cwd = await mkdtemp(join(tmpdir(), "research-ranges-"));
	directories.push(cwd);
	await writeFile(
		join(cwd, "source.md"),
		Array.from({ length: 12 }, (_, index) => `Range ${index + 1} ${"evidence ".repeat(7)}`).join("\n"),
	);
	return cwd;
}

type Hits = { hits: { source_id: string }[] };
type Read = {
	content: string;
	read_receipt: { receipt_id: string };
	read_receipts: Record<string, number | string>[];
};

describe("PDF page citation markers", () => {
	it("returns separate native source ranges without claiming their unread gap", async () => {
		const cwd = await workspace();
		const pi = fakePi({ cwd });
		const search = await pi.call("research_search_sources", { query: "Range", source_dir: "." });
		const id = (search.details as Hits).hits[0].source_id;
		await pi.call("research_read_source", { source_id: id, max_chars: 200 });
		const second = await pi.call("research_read_source", { source_id: id, start_line: 9, max_chars: 200 });
		const read = second.details as Read;
		expect(read.read_receipts.map((range) => [range.start_line, range.end_line])).toEqual([
			[1, 2],
			[9, 10],
		]);
		expect(read.content).not.toContain("Range 8 ");
		expect(read.read_receipt.receipt_id).not.toBe(read.read_receipts[0].receipt_id);
		await writeFile(join(cwd, "source.md"), "Changed after the reads.");
		await expect(
			pi.call("research_deposit_research_note", {
				title: "Candidate",
				markdown: "Old result",
				source_ids: [id],
			}),
		).rejects.toThrow("Source changed");
	});

	it("finds the pages actually present in a read excerpt", () => {
		expect(pageRange("[[page:5]] methods\n[[page:6]] results")).toEqual({ start: 5, end: 6 });
		expect(pageRange("plain text")).toBeUndefined();
	});

	it("adds a page fragment only when a page was read", () => {
		expect(citationUri("file.pdf", { start: 5, end: 6 })).toBe("file.pdf#page=5");
		expect(citationUri("note.md", undefined)).toBe("note.md");
	});
});

describe("evidence across the two entries", () => {
	it("deposits a note from reads the read-only entry recorded in the session branch", async () => {
		const cwd = await workspace();
		const pi = fakePi({ cwd });
		expect(pi.owners.get("research_read_source")).toBe("readonly");
		expect(pi.owners.get("research_deposit_research_note")).toBe("full");
		const search = await pi.call("research_search_sources", { query: "Range", source_dir: "." });
		const id = (search.details as Hits).hits[0].source_id;
		const read = await pi.call("research_read_source", { source_id: id });
		expect(read.details).toMatchObject({ v: 1, source_id: id, source_root: ".", file: "source.md" });
		const note = await pi.call("research_deposit_research_note", {
			title: "Ranges",
			markdown: "Twelve ranges.",
			source_ids: [id],
		});
		expect(note.details).toMatchObject({
			v: 1,
			path: ".pi/research-notes/ranges.md",
			status: "written",
			title: "Ranges",
			slug: "ranges",
			source_ids: [id],
			scientificallyVerified: false,
		});
		expect(note.details.note_sha256).toMatch(/^[a-f0-9]{64}$/);
		const receipt = note.details.delivery_receipt as { sources: Array<Record<string, unknown>> };
		expect(receipt.sources).toHaveLength(1);
		expect(receipt.sources[0]).toMatchObject({
			path: "source.md",
			title: "source",
		});
		expect(await readFile(join(cwd, ".pi/research-notes/ranges.md"), "utf8")).toContain(`(sha256: `);
		expect((await pi.call("research_status", {})).details).toMatchObject({ v: 1, reads: 1, deposits: 1 });
	});

	it("refuses a source never read in this branch", async () => {
		const cwd = await workspace();
		const pi = fakePi({ cwd });
		await expect(
			pi.call("research_deposit_research_note", { title: "T", markdown: "M", source_ids: ["unread"] }),
		).rejects.toThrow("current read receipt");
	});

	it("reads its default source directory from pi-research.sourceDir", async () => {
		const cwd = await workspace();
		await mkdir(join(cwd, "papers"));
		await writeFile(join(cwd, "papers/only.md"), "Papers directory evidence");
		const pi = fakePi({ cwd, settings: { "pi-research": { sourceDir: "papers" } } });
		const search = await pi.call("research_search_sources", { query: "evidence" });
		expect(search.details).toMatchObject({ count: 1, hits: [{ path: "only.md" }] });
	});
});
