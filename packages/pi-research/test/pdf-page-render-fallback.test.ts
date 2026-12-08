import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PDF_RENDER_BRAND, PDF_RENDER_TOPIC, type PdfPageRenderRequest } from "../src/pdf-page-render.js";
import { fakePi } from "./fake-pi.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const TINY_PNG_B64 = TINY_PNG.toString("base64");

async function createTempPdf(name = "paper.pdf") {
	const cwd = await mkdtemp(join(tmpdir(), "pi-research-pdf-fallback-"));
	dirs.push(cwd);
	const pdfPath = join(cwd, name);
	await writeFile(pdfPath, Buffer.from("%PDF-1.4\n%fixture\n%%EOF\n", "utf8"));
	return { cwd, pdfPath };
}

it("falls back safely to explicit path when source_id is not indexed, without forging source_id", async () => {
	const { cwd } = await createTempPdf("fallback.pdf");
	const { pdfPath: outsidePdf } = await createTempPdf("outside-secret.pdf");
	const pi = fakePi({ cwd, entries: "readonly" });
	pi.events.on(PDF_RENDER_TOPIC, (raw: unknown) => {
		(raw as PdfPageRenderRequest).reply({
			v: 1,
			[PDF_RENDER_BRAND]: true,
			ok: true,
			totalPages: 3,
			pages: [
				{
					page: 1,
					mimeType: "image/png",
					data: TINY_PNG_B64,
					width: 600,
					height: 800,
					bytes: TINY_PNG.length,
				},
			],
		});
	});

	// 1. Unknown source_id + valid workspace path -> renders via path and omits source_id
	const okRes = await pi.call("research_read_pdf_pages", {
		source_id: "fallback.pdf",
		path: "fallback.pdf",
		pages: [1],
	});
	expect(okRes.details).toMatchObject({ status: "rendered", renderer: "host", total_pages: 3 });
	expect((okRes.details as { source_id?: string }).source_id).toBeUndefined();
	expect(okRes.content[1]).toEqual({ type: "image", mimeType: "image/png", data: TINY_PNG_B64 });

	// 2. Unknown source_id + out-of-workspace path -> still blocked by containment
	await expect(
		pi.call("research_read_pdf_pages", {
			source_id: "nonexistent-id",
			path: outsidePdf,
			pages: [1],
		}),
	).rejects.toThrow(/must stay inside/i);

	// 2b. Unknown source_id + in-workspace symlink escaping outside -> still blocked by realpath + containment
	await symlink(outsidePdf, join(cwd, "escape.pdf"));
	await expect(
		pi.call("research_read_pdf_pages", {
			source_id: "nonexistent-id",
			path: "escape.pdf",
			pages: [1],
		}),
	).rejects.toThrow(/must stay inside/i);

	// 3. Unknown source_id without path -> still throws original source_id error
	await expect(
		pi.call("research_read_pdf_pages", {
			source_id: "nonexistent-id",
			pages: [1],
		}),
	).rejects.toThrow("source_id not found in current session; call research_search_sources or pass path");
});
