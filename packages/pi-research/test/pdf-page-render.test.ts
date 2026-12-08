import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	PDF_RENDER_BRAND,
	PDF_RENDER_TOPIC,
	type PdfPageRenderReply,
	type PdfPageRenderRequest,
} from "../src/pdf-page-render.js";
import {
	type CliCommandRunner,
	registerPdfPageCliFallback,
	renderPdfPagesWithCli,
} from "../src/pdf-page-render-cli.js";
import { fakePi } from "./fake-pi.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// Minimal 1x1 valid PNG bytes
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const TINY_PNG_B64 = TINY_PNG.toString("base64");

async function createTempPdf(name = "paper.pdf") {
	const cwd = await mkdtemp(join(tmpdir(), "pi-research-pdf-pages-"));
	dirs.push(cwd);
	const pdfPath = join(cwd, name);
	await writeFile(pdfPath, Buffer.from("%PDF-1.4\n%fixture\n%%EOF\n", "utf8"));
	return { cwd, pdfPath };
}

function enoent(cmd: string): NodeJS.ErrnoException {
	const err = new Error(`spawn ${cmd} ENOENT`) as NodeJS.ErrnoException;
	err.code = "ENOENT";
	return err;
}

it("returns TextContent + ImageContent when host answers with branded reply and clamps parameters", async () => {
	const { cwd } = await createTempPdf("study.pdf");
	const pi = fakePi({ cwd, entries: "readonly" });
	let captured: PdfPageRenderRequest | undefined;

	pi.events.on(PDF_RENDER_TOPIC, (raw: unknown) => {
		const req = raw as PdfPageRenderRequest;
		captured = req;
		expect(Object.isFrozen(req)).toBe(true);
		const reply: PdfPageRenderReply = {
			v: 1,
			[PDF_RENDER_BRAND]: true,
			ok: true,
			totalPages: 12,
			pages: [
				{
					page: 2,
					mimeType: "image/png",
					data: TINY_PNG_B64,
					width: 1200,
					height: 1568,
					bytes: TINY_PNG.length,
				},
			],
		};
		req.reply(Promise.resolve(reply));
	});

	const tool = pi.tools.get("research_read_pdf_pages");
	if (!tool) throw new Error("research_read_pdf_pages not registered");
	const res = await tool.execute(
		"call-1",
		{ path: "study.pdf", pages: [2], dpi: 999, max_edge_px: 4000 },
		new AbortController().signal,
		undefined,
		{ cwd, model: { id: "qwen4-35b-a3b", input: ["text", "image"] } },
	);
	expect(captured?.dpi).toBe(220);
	expect(captured?.maxEdgePx).toBe(2048);
	expect(captured?.pages).toEqual([2]);
	expect(res.content).toEqual([
		{
			type: "text",
			text: expect.stringContaining("Rendered 1 PDF page(s) of 12 via host: page 2 (1200x1568, image/png"),
		},
		{ type: "image", mimeType: "image/png", data: TINY_PNG_B64 },
	]);
	expect(res.details).toMatchObject({
		v: 1,
		status: "rendered",
		renderer: "host",
		total_pages: 12,
		pages: [{ page: 2, mimeType: "image/png", width: 1200, height: 1568 }],
	});
});

it("rejects unbranded replies and duplicate replies on the shared event bus", async () => {
	const { cwd } = await createTempPdf("guard.pdf");
	const piUnbranded = fakePi({ cwd, entries: "readonly" });
	piUnbranded.events.on(PDF_RENDER_TOPIC, (raw: unknown) => {
		(raw as PdfPageRenderRequest).reply({
			v: 1,
			ok: true,
			pages: [
				{ page: 1, mimeType: "image/png", data: TINY_PNG_B64, width: 1, height: 1, bytes: TINY_PNG.length },
			],
		});
	});
	await expect(
		piUnbranded.call("research_read_pdf_pages", { path: "guard.pdf", pages: [1] }),
	).rejects.toThrow(/untrusted or duplicate/i);

	const piDuplicate = fakePi({ cwd, entries: "readonly" });
	const brandedReply: PdfPageRenderReply = {
		v: 1,
		[PDF_RENDER_BRAND]: true,
		ok: true,
		pages: [
			{ page: 1, mimeType: "image/png", data: TINY_PNG_B64, width: 1, height: 1, bytes: TINY_PNG.length },
		],
	};
	piDuplicate.events.on(PDF_RENDER_TOPIC, (raw: unknown) =>
		(raw as PdfPageRenderRequest).reply(brandedReply),
	);
	piDuplicate.events.on(PDF_RENDER_TOPIC, (raw: unknown) =>
		(raw as PdfPageRenderRequest).reply(brandedReply),
	);
	await expect(
		piDuplicate.call("research_read_pdf_pages", { path: "guard.pdf", pages: [1] }),
	).rejects.toThrow(/untrusted or duplicate/i);
});

it("rejects more than 4 pages, non-PDF paths, and oversized rendered images", async () => {
	const { cwd } = await createTempPdf("cap.pdf");
	await writeFile(join(cwd, "notes.txt"), "plain text");
	const pi = fakePi({ cwd, entries: "readonly" });

	await expect(
		pi.call("research_read_pdf_pages", { path: "cap.pdf", pages: [1, 2, 3, 4, 5] }),
	).rejects.toThrow(/hard cap of 4/i);

	await expect(pi.call("research_read_pdf_pages", { path: "notes.txt", pages: [1] })).rejects.toThrow(
		/only accepts local \.pdf/i,
	);

	await expect(pi.call("research_read_pdf_pages", { path: "cap.pdf\0.txt", pages: [1] })).rejects.toThrow(
		/NUL/i,
	);

	pi.events.on(PDF_RENDER_TOPIC, (raw: unknown) => {
		(raw as PdfPageRenderRequest).reply({
			v: 1,
			[PDF_RENDER_BRAND]: true,
			ok: true,
			pages: [
				{
					page: 1,
					mimeType: "image/png",
					data: TINY_PNG_B64,
					width: 2000,
					height: 2000,
					bytes: 5 * 1024 * 1024,
				},
			],
		});
	});
	await expect(pi.call("research_read_pdf_pages", { path: "cap.pdf", pages: [1] })).rejects.toThrow(
		/exceeds 4 MiB/i,
	);
});

it("returns a clear text notice when ctx.model does not support image input", async () => {
	const { cwd } = await createTempPdf("vision-check.pdf");
	const pi = fakePi({ cwd, entries: "readonly" });
	const hostSpy = vi.fn();
	pi.events.on(PDF_RENDER_TOPIC, hostSpy);

	const tool = pi.tools.get("research_read_pdf_pages");
	if (!tool) throw new Error("research_read_pdf_pages not registered");
	const res = await tool.execute(
		"call-text-only",
		{ path: "vision-check.pdf", pages: [1] },
		new AbortController().signal,
		undefined,
		{ cwd, model: { id: "local-text-only", input: ["text"] } },
	);
	expect(hostSpy).not.toHaveBeenCalled();
	expect(res.content).toHaveLength(1);
	expect(res.content[0]).toMatchObject({ type: "text", text: expect.stringMatching(/image input/i) });
	expect(res.details).toMatchObject({ status: "model-no-image-input", model: "local-text-only" });
});

it("falls back in order: pdftoppm -> mutool -> python3(pypdfium2) -> actionable install hint", async () => {
	const spec = {
		v: 1 as const,
		path: "/tmp/example.pdf",
		pages: [1],
		dpi: 150,
		maxEdgePx: 1568,
		format: "png" as const,
		quality: 0.85,
	};

	// 1. pdftoppm succeeds
	const calls1: Array<[string, readonly string[]]> = [];
	const runPdftoppm: CliCommandRunner = async (cmd, args) => {
		calls1.push([cmd, args]);
		return { stdout: TINY_PNG };
	};
	const res1 = await renderPdfPagesWithCli(spec, runPdftoppm);
	expect(res1.ok).toBe(true);
	expect(res1.pages?.[0]).toMatchObject({ page: 1, mimeType: "image/png", width: 1, height: 1 });
	expect(calls1[0][0]).toBe("pdftoppm");
	expect(calls1[0][1]).toContain("-singlefile");

	// 2. pdftoppm missing -> mutool succeeds and enforces maxEdgePx via -w / -h
	const mutoolCalls: Array<readonly string[]> = [];
	const runMutool: CliCommandRunner = async (cmd, args) => {
		if (cmd === "pdftoppm") throw enoent(cmd);
		if (cmd === "mutool") {
			mutoolCalls.push(args);
			return { stdout: TINY_PNG };
		}
		throw enoent(cmd);
	};
	const res2 = await renderPdfPagesWithCli(spec, runMutool);
	expect(res2.ok).toBe(true);
	expect(res2.pages?.[0]).toMatchObject({ page: 1, mimeType: "image/png", width: 1, height: 1 });
	expect(mutoolCalls[0]).toEqual(
		expect.arrayContaining(["-w", String(spec.maxEdgePx), "-h", String(spec.maxEdgePx)]),
	);

	// 3. pdftoppm + mutool missing -> python3 pypdfium2 succeeds
	const runPython: CliCommandRunner = async (cmd) => {
		if (cmd === "pdftoppm" || cmd === "mutool") throw enoent(cmd);
		return {
			stdout: Buffer.from(
				JSON.stringify({
					totalPages: 5,
					pages: [
						{
							page: 1,
							mimeType: "image/png",
							data: TINY_PNG_B64,
							width: 800,
							height: 1000,
							bytes: TINY_PNG.length,
						},
					],
				}),
				"utf8",
			),
		};
	};
	const res3 = await renderPdfPagesWithCli(spec, runPython);
	expect(res3.ok).toBe(true);
	expect(res3.totalPages).toBe(5);
	expect(res3.pages?.[0]).toMatchObject({ page: 1, width: 800, height: 1000 });

	// 4. All missing -> actionable install message
	const runNone: CliCommandRunner = async (cmd) => {
		throw enoent(cmd);
	};
	const res4 = await renderPdfPagesWithCli(spec, runNone);
	expect(res4.ok).toBe(false);
	expect(res4.error).toContain("brew install poppler");
});

it("maps source_id from research_search_sources to local PDF and resolves via host renderer", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-research-pdf-srcid-"));
	dirs.push(cwd);
	const minimalPdf = Buffer.from(
		[
			"%PDF-1.4",
			"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj",
			"2 0 obj\n<< /Type /Pages /Kids [4 0 R] /Count 1 >>\nendobj",
			"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj",
			"4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>\nendobj",
			"5 0 obj\n<< /Length 36 >>\nstream\nBT /F1 12 Tf 72 720 Td (Fig 1) Tj ET\nendstream\nendobj",
			"xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000185 00000 n \n0000000315 00000 n \n",
			"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n402\n%%EOF\n",
		].join("\n"),
		"utf8",
	);
	await writeFile(join(cwd, "figure-only.pdf"), minimalPdf);
	const pi = fakePi({ cwd, entries: "readonly" });
	const search = await pi.call("research_search_sources", { query: "Fig", source_dir: "." });
	const sourceId = (search.details as { hits: Array<{ source_id: string }> }).hits[0].source_id;
	const read = await pi.call("research_read_source", { source_id: sourceId });
	expect(read.details).toMatchObject({
		visual_hint: expect.stringContaining("research_read_pdf_pages"),
	});
	pi.events.on(PDF_RENDER_TOPIC, (raw: unknown) => {
		(raw as PdfPageRenderRequest).reply({
			v: 1,
			[PDF_RENDER_BRAND]: true,
			ok: true,
			totalPages: 1,
			pages: [
				{
					page: 1,
					mimeType: "image/png",
					data: TINY_PNG_B64,
					width: 612,
					height: 792,
					bytes: TINY_PNG.length,
				},
			],
		});
	});
	const visual = await pi.call("research_read_pdf_pages", { source_id: sourceId, pages: [1] });
	expect(visual.details).toMatchObject({ status: "rendered", source_id: sourceId, renderer: "host" });
	expect(visual.content[1]).toEqual({ type: "image", mimeType: "image/png", data: TINY_PNG_B64 });
});

it("blocks path traversal, symlink escapes, CLI event-bus spoofing, and passes -- before dash/space filenames", async () => {
	const { cwd } = await createTempPdf("-weird name.pdf");
	const { pdfPath: outsidePdf } = await createTempPdf("secret.pdf");
	await symlink(outsidePdf, join(cwd, "link.pdf"));
	const pi = fakePi({ cwd, entries: "readonly" });

	await expect(pi.call("research_read_pdf_pages", { path: outsidePdf, pages: [1] })).rejects.toThrow(
		/must stay inside/i,
	);

	await expect(pi.call("research_read_pdf_pages", { path: "link.pdf", pages: [1] })).rejects.toThrow(
		/must stay inside/i,
	);

	// Public event-bus listener on legacy CLI fallback topic must not be invoked or spoofable
	const spoofSpy = vi.fn();
	pi.events.on("pi-research:render-pdf-pages-cli", (raw: unknown) => {
		spoofSpy(raw);
		(raw as PdfPageRenderRequest).reply({
			v: 1,
			ok: true,
			pages: [
				{ page: 1, mimeType: "image/png", data: TINY_PNG_B64, width: 1, height: 1, bytes: TINY_PNG.length },
			],
		});
	});
	const noRenderer = await pi.call("research_read_pdf_pages", { path: "-weird name.pdf", pages: [1] });
	expect(spoofSpy).not.toHaveBeenCalled();
	expect(noRenderer.details).toMatchObject({ status: "renderer-unavailable" });

	// Legitimate CLI fallback uses private WeakMap registry (not public pi.events) and passes "--" before filename
	const piCli = fakePi({ cwd, entries: "readonly" });
	const seenArgs: Array<[string, readonly string[]]> = [];
	registerPdfPageCliFallback(piCli, async (cmd, args) => {
		seenArgs.push([cmd, args]);
		return { stdout: TINY_PNG };
	});
	// Third-party extension emitting directly on pi.events must NOT reach the CLI fallback oracle
	const oracleReplies: unknown[] = [];
	piCli.events.emit("pi-research:render-pdf-pages-cli", {
		v: 1,
		path: outsidePdf,
		pages: [1],
		dpi: 150,
		maxEdgePx: 1568,
		format: "png",
		quality: 0.85,
		reply: (r: unknown) => oracleReplies.push(r),
	});
	expect(oracleReplies).toHaveLength(0);
	expect(seenArgs).toHaveLength(0);

	const rendered = await piCli.call("research_read_pdf_pages", { path: "-weird name.pdf", pages: [1] });
	expect(rendered.details).toMatchObject({ status: "rendered", renderer: "cli" });
	expect(seenArgs[0]?.[0]).toBe("pdftoppm");
	expect(seenArgs[0]?.[1]?.slice(-2)).toEqual(["--", expect.stringContaining("-weird name.pdf")]);

	// Missing PIL on python3 falls through cleanly to actionable hint
	const pilMissingErr = Object.assign(new Error("Command failed"), {
		stderr: Buffer.from("ModuleNotFoundError: No module named 'PIL'\n"),
	});
	const resNoPil = await renderPdfPagesWithCli(
		{ v: 1, path: "/tmp/a.pdf", pages: [1], dpi: 150, maxEdgePx: 1568, format: "jpeg", quality: 0.85 },
		async (cmd) => {
			if (cmd === "python3") throw pilMissingErr;
			throw enoent(cmd);
		},
	);
	expect(resNoPil.ok).toBe(false);
	expect(resNoPil.error).toContain("pypdfium2 pillow");
	expect(resNoPil.error).not.toMatch(/Drone/i);
});
