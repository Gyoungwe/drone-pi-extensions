import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { selectReadLines } from "../src/evidence-loop-parse.js";
import { formatPdfPageLines, nodeSourceFiles } from "../src/evidence-node-files.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** Build a minimal valid PDF 1.4 with one content stream per page. */
function buildMinimalPdf(pageStreams: readonly string[]): Buffer {
	const objects: string[] = [];
	const pageObjectIds: number[] = [];
	const fontObjectId = 3;
	// 1: Catalog, 2: Pages, 3: Font
	objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	objects.push(""); // placeholder for 2: Pages
	objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

	let nextId = 4;
	for (const stream of pageStreams) {
		const pageId = nextId++;
		const contentId = nextId++;
		pageObjectIds.push(pageId);
		objects.push(
			`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObjectId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
		);
		const byteLen = Buffer.byteLength(stream, "utf8");
		objects.push(`${contentId} 0 obj\n<< /Length ${byteLen} >>\nstream\n${stream}\nendstream\nendobj\n`);
	}
	const kids = pageObjectIds.map((id) => `${id} 0 R`).join(" ");
	objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageObjectIds.length} >>\nendobj\n`;

	let body = "%PDF-1.4\n";
	const offsets: number[] = [0];
	for (const obj of objects) {
		offsets.push(Buffer.byteLength(body, "utf8"));
		body += obj;
	}
	const xrefOffset = Buffer.byteLength(body, "utf8");
	body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i < offsets.length; i += 1) {
		body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	}
	body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(body, "utf8");
}

describe("P0-2 PDF text layout, safe slicing, and low-density annotation", () => {
	it("reconstructs natural line breaks and paragraph breaks from hasEOL and transform[5]", () => {
		const items = [
			{ str: "Title", hasEOL: true, transform: [12, 0, 0, 12, 72, 720], height: 12 },
			{ str: "First", hasEOL: false, transform: [10, 0, 0, 10, 72, 700], height: 10 },
			{ str: "sentence.", hasEOL: false, transform: [10, 0, 0, 10, 100, 700], height: 10 },
			{ str: "Second line", hasEOL: false, transform: [10, 0, 0, 10, 72, 686], height: 10 },
			{ str: "New paragraph", hasEOL: false, transform: [10, 0, 0, 10, 72, 650], height: 10 },
		];
		expect(formatPdfPageLines(items)).toBe("Title\nFirst sentence.\nSecond line\n\nNew paragraph");
	});

	it("preserves multi-line structure from real PDFs and flags low-text-density / scanned pages", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-research-pdf-text-"));
		dirs.push(dir);
		const pdfPath = join(dir, "sample.pdf");
		const page1 = [
			"BT /F1 12 Tf 72 720 Td (Comparative genomics reveals conserved synteny blocks across vertebrate lineages.) Tj ET",
			"BT /F1 12 Tf 72 700 Td (Second line with detailed statistical results p < 0.001 and n = 42 samples.) Tj ET",
			"BT /F1 12 Tf 72 660 Td (Second paragraph discussing methodology and validation protocols.) Tj ET",
		].join("\n");
		const page2 = ""; // scanned / image-only page
		const page3 = "BT /F1 12 Tf 72 720 Td (Figure 1) Tj ET"; // low text density (< 80 chars)
		await writeFile(pdfPath, buildMinimalPdf([page1, page2, page3]));

		const extracted = await nodeSourceFiles.readPdfText(pdfPath);
		expect(extracted).toContain("[visual_recommended: pages 2, 3");
		expect(extracted).toContain("[[page:1]]\nComparative genomics");
		expect(extracted).toContain("\nSecond line with detailed statistical results");
		expect(extracted).toContain("\n\nSecond paragraph discussing methodology");
		expect(extracted).toContain("[[page:2]]");
		expect(extracted).toContain("[[page:3]]\nFigure 1");
	});

	it("slices oversized single lines safely instead of throwing when a line exceeds max_chars", () => {
		const giantLine = "A".repeat(15_000);
		const body = `${giantLine}\nNext line`;
		const sliced = selectReadLines(body, 1, 400);
		expect(sliced.startLine).toBe(1);
		expect(sliced.endLine).toBe(1);
		expect(sliced.readText.length).toBeLessThanOrEqual(400);
		expect(sliced.readText).toContain("AAAA");
		expect(sliced.readText).toMatch(/truncated/i);
		expect(sliced.readText).toContain("start_line=2");

		const next = selectReadLines(body, 2, 400);
		expect(next.readText).toBe("Next line");
	});

	it("ignores synthetic empty hasEOL items at y=0 so paragraph breaks are not spuriously inserted", () => {
		const items = [
			{ str: "Line one", hasEOL: false, transform: [10, 0, 0, 10, 72, 700], height: 10 },
			{ str: "", hasEOL: true, transform: [1, 0, 0, 1, 0, 0], height: 0 },
			{ str: "Line two", hasEOL: false, transform: [10, 0, 0, 10, 72, 688], height: 10 },
		];
		expect(formatPdfPageLines(items)).toBe("Line one\nLine two");
	});
});
