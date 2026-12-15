import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { researchConfig } from "../src/config.js";
import { isSensitiveSourcePath, resolveExtraSourceDirs } from "../src/extra-source-dirs.js";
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

function makeMinimalPdf(text: string): Buffer {
	const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
	return Buffer.from(
		[
			"%PDF-1.4",
			"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj",
			"2 0 obj\n<< /Type /Pages /Kids [4 0 R] /Count 1 >>\nendobj",
			"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj",
			"4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>\nendobj",
			`5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj`,
			"xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000185 00000 n \n0000000315 00000 n \n",
			"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n402\n%%EOF\n",
		].join("\n"),
		"utf8",
	);
}

async function tempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function attachMockHostRenderer(pi: ReturnType<typeof fakePi>) {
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
}

it("extraSourceDirs: expands ~, merges settings and env with deduplication, and drops missing/non-directory entries", async () => {
	const fakeHome = await tempDir("pi-research-home-");
	const libA = join(fakeHome, "Literature-PDFs");
	const libB = join(fakeHome, "Shared-Papers");
	const filePath = join(fakeHome, "not-a-dir.txt");
	await mkdir(libA, { recursive: true });
	await mkdir(libB, { recursive: true });
	await writeFile(filePath, "hello");

	const resolved = resolveExtraSourceDirs(
		["~/Literature-PDFs", join(fakeHome, "missing-dir"), filePath, "relative/path"],
		[libA, libB, ""].join(delimiter),
		fakeHome,
	);
	expect(resolved.dirs).toEqual([await realpath(libA), await realpath(libB)]);
	expect(resolved.diagnostics).toEqual([
		{ raw: join(fakeHome, "missing-dir"), reason: "not-found" },
		{ raw: filePath, reason: "not-directory" },
		{ raw: "relative/path", reason: "invalid" },
		{ raw: "", reason: "empty" },
	]);
});

it("hard-blocks filesystem root, $HOME root, ~/.pi, ~/.ssh, ~/.aws, ~/.gnupg, ~/.config, /etc, and symlinks to them", async () => {
	const fakeHome = await tempDir("pi-research-sensitive-home-");
	const piAgentDir = join(fakeHome, ".pi", "agent");
	const sshDir = join(fakeHome, ".ssh");
	for (const dir of [
		piAgentDir,
		sshDir,
		join(fakeHome, ".aws"),
		join(fakeHome, ".gnupg"),
		join(fakeHome, ".config"),
	]) {
		await mkdir(dir, { recursive: true });
	}
	const safeLinkToPi = join(fakeHome, "sneaky-link-to-pi");
	const safeLinkToSsh = join(fakeHome, "sneaky-link-to-ssh");
	await symlink(piAgentDir, safeLinkToPi);
	await symlink(sshDir, safeLinkToSsh);

	const resolved = resolveExtraSourceDirs(
		[
			"/",
			"~",
			fakeHome,
			"~/.pi",
			"~/.pi/agent",
			"~/.ssh",
			"~/.aws",
			"~/.gnupg",
			"~/.config",
			"/etc",
			safeLinkToPi,
			safeLinkToSsh,
		],
		undefined,
		fakeHome,
	);
	expect(resolved.dirs).toEqual([]);
	expect(resolved.diagnostics.map((d) => d.reason)).toEqual([
		"filesystem-root",
		"home-root",
		"home-root",
		"sensitive-path",
		"sensitive-path",
		"sensitive-path",
		"sensitive-path",
		"sensitive-path",
		"sensitive-path",
		"sensitive-path",
		"sensitive-path",
		"sensitive-path",
	]);
	expect(isSensitiveSourcePath("C:\\Windows\\System32", fakeHome)).toBe(true);
	expect(isSensitiveSourcePath("/System/Library", fakeHome)).toBe(true);
});

it("reads extraSourceDirs from settings and PI_RESEARCH_EXTRA_SOURCE_DIRS in researchConfig", async () => {
	const lib = await tempDir("pi-research-cfg-lib-");
	const cfg = researchConfig({ "pi-research": { extraSourceDirs: [lib] } }, {});
	expect(cfg.extraSourceDirs).toEqual([await realpath(lib)]);

	const cfgEnv = researchConfig({}, { PI_RESEARCH_EXTRA_SOURCE_DIRS: lib });
	expect(cfgEnv.extraSourceDirs).toEqual([await realpath(lib)]);
});

it("extraSourceDirs: auto-discovers PDFs in an empty workspace, reads them, renders pages, and deposits notes in cwd", async () => {
	const cwd = await tempDir("pi-research-empty-ws-");
	const lib = await tempDir("pi-research-zotero-lib-");
	const subDir = join(lib, "03_aphid_symbiont");
	await mkdir(subDir, { recursive: true });
	const pdfPath = join(subDir, "buchnera-symbiosis.pdf");
	await writeFile(pdfPath, makeMinimalPdf("Buchnera aphid endosymbiont genome reduction"));

	const pi = fakePi({ cwd, settings: { "pi-research": { extraSourceDirs: [lib] } } });
	attachMockHostRenderer(pi);

	const search = await pi.call("research_search_sources", { query: "Buchnera" });
	const hits = (search.details as { hits: Array<{ source_id: string; path: string; source_root: string }> })
		.hits;
	expect(hits).toHaveLength(1);
	expect(hits[0]?.path).toBe("03_aphid_symbiont/buchnera-symbiosis.pdf");
	expect(hits[0]?.source_root).toBe(await realpath(lib));

	const sourceId = hits[0]?.source_id ?? "";
	expect(sourceId).not.toBe("");
	const read = await pi.call("research_read_source", { source_id: sourceId });
	expect(read.details).toMatchObject({
		v: 1,
		source_id: sourceId,
		source_root: await realpath(lib),
		file: await realpath(pdfPath),
	});

	const subSearch = await pi.call("research_search_sources", { query: "Buchnera", source_dir: subDir });
	expect((subSearch.details as { count: number }).count).toBe(1);

	const visualById = await pi.call("research_read_pdf_pages", { source_id: sourceId, pages: [1] });
	expect(visualById.details).toMatchObject({ status: "rendered", source_id: sourceId, renderer: "host" });
	const visualByPath = await pi.call("research_read_pdf_pages", { path: pdfPath, pages: [1] });
	expect(visualByPath.details).toMatchObject({ status: "rendered", renderer: "host" });

	const note = await pi.call("research_deposit_research_note", {
		title: "Buchnera Summary",
		markdown: "Genome reduction observed in aphid endosymbiont.",
		source_ids: [sourceId],
	});
	expect(note.details).toMatchObject({
		status: "written",
		path: ".pi/research-notes/buchnera-summary.md",
		source_ids: [sourceId],
	});
	expect(await readFile(join(cwd, ".pi/research-notes/buchnera-summary.md"), "utf8")).toContain(
		"buchnera-symbiosis",
	);
});

it("works with PI_RESEARCH_EXTRA_SOURCE_DIRS env var and merges with workspace research-sources", async () => {
	const cwd = await tempDir("pi-research-union-ws-");
	const lib = await tempDir("pi-research-union-lib-");
	await mkdir(join(cwd, "research-sources"), { recursive: true });
	await writeFile(join(cwd, "research-sources", "local.md"), "Shared phylogeny local note");
	await writeFile(join(lib, "global.pdf"), makeMinimalPdf("Shared phylogeny global paper"));

	const prev = process.env.PI_RESEARCH_EXTRA_SOURCE_DIRS;
	process.env.PI_RESEARCH_EXTRA_SOURCE_DIRS = lib;
	try {
		const pi = fakePi({ cwd });
		const search = await pi.call("research_search_sources", { query: "phylogeny" });
		const hits = (search.details as { hits: Array<{ path: string; source_root: string }> }).hits;
		expect(hits).toHaveLength(2);
		expect(hits.map((h) => h.path).sort()).toEqual(["global.pdf", "local.md"]);
	} finally {
		if (prev === undefined) delete process.env.PI_RESEARCH_EXTRA_SOURCE_DIRS;
		else process.env.PI_RESEARCH_EXTRA_SOURCE_DIRS = prev;
	}
});

it("blocks symlink escapes, .. traversal, and non-PDF files in extraSourceDirs", async () => {
	const cwd = await tempDir("pi-research-escape-ws-");
	const lib = await tempDir("pi-research-escape-lib-");
	const outside = await tempDir("pi-research-outside-");
	const secretPdf = join(outside, "secret.pdf");
	await writeFile(secretPdf, makeMinimalPdf("Top secret outside pdf"));
	await writeFile(join(lib, "readme.txt"), "Not a pdf");
	await symlink(secretPdf, join(lib, "escape-link.pdf"));
	await symlink(outside, join(lib, "escape-dir"));

	const pi = fakePi({ cwd, settings: { "pi-research": { extraSourceDirs: [lib] } } });

	await expect(
		pi.call("research_search_sources", { query: "secret", source_dir: join(lib, "..", "..") }),
	).rejects.toThrow(/must stay inside/i);
	await expect(
		pi.call("research_search_sources", { query: "secret", source_dir: join(lib, "escape-dir") }),
	).rejects.toThrow(/must stay inside/i);
	await expect(
		pi.call("research_read_pdf_pages", { path: join(lib, "escape-link.pdf"), pages: [1] }),
	).rejects.toThrow(/must stay inside/i);
	await expect(
		pi.call("research_read_pdf_pages", { path: join(lib, "..", "nonexistent.pdf"), pages: [1] }),
	).rejects.toThrow();
	await expect(
		pi.call("research_read_pdf_pages", { path: join(lib, "readme.txt"), pages: [1] }),
	).rejects.toThrow(/only accepts local \.pdf/i);
});

it("refuses any write into extraSourceDirs via symlinked .pi/research-notes or overlapping cwd", async () => {
	const cwd = await tempDir("pi-research-ro-ws-");
	const lib = await tempDir("pi-research-ro-lib-");
	await writeFile(join(lib, "valid.pdf"), makeMinimalPdf("Valid library pdf"));

	const pi = fakePi({ cwd, settings: { "pi-research": { extraSourceDirs: [lib] } } });
	const search = await pi.call("research_search_sources", { query: "Valid" });
	const sourceId = (search.details as { hits: Array<{ source_id: string }> }).hits[0]?.source_id ?? "";
	expect(sourceId).not.toBe("");
	await pi.call("research_read_source", { source_id: sourceId });
	await mkdir(join(cwd, ".pi"), { recursive: true });
	await symlink(lib, join(cwd, ".pi", "research-notes"));
	await expect(
		pi.call("research_deposit_research_note", {
			title: "Symlink Escape Note",
			markdown: "Must not write into extraSourceDirs",
			source_ids: [sourceId],
		}),
	).rejects.toThrow(/symlink|extraSourceDirs/i);

	const piInLib = fakePi({ cwd: lib, settings: { "pi-research": { extraSourceDirs: [lib] } } });
	const s2 = await piInLib.call("research_search_sources", { query: "Valid" });
	const id2 = (s2.details as { hits: Array<{ source_id: string }> }).hits[0]?.source_id ?? "";
	expect(id2).not.toBe("");
	await piInLib.call("research_read_source", { source_id: id2 });
	await expect(
		piInLib.call("research_deposit_research_note", {
			title: "Write Inside Lib",
			markdown: "Must refuse writing inside read-only extraSourceDirs",
			source_ids: [id2],
		}),
	).rejects.toThrow(/extraSourceDirs/i);
});

it("refuses case-variant cwd writes into extraSourceDirs, blocks revoked extraSourceDirs in PDF page render, and resolves symlinked customHome in isSensitiveSourcePath", async () => {
	const fakeHome = await tempDir("pi-research-symlink-home-");
	const piDir = join(fakeHome, ".pi");
	await mkdir(piDir, { recursive: true });
	expect(isSensitiveSourcePath(await realpath(piDir), fakeHome)).toBe(true);

	const parent = await tempDir("pi-research-case-");
	const mixedLib = join(parent, "Literature-PDFs");
	await mkdir(mixedLib, { recursive: true });
	const pdfPath = join(mixedLib, "paper.pdf");
	await writeFile(pdfPath, makeMinimalPdf("Case sensitivity regression test"));

	const settings: Record<string, unknown> = { "pi-research": { extraSourceDirs: [mixedLib] } };
	const cwd = await tempDir("pi-research-revoke-ws-");
	const pi = fakePi({ cwd, settings });
	attachMockHostRenderer(pi);

	const search = await pi.call("research_search_sources", { query: "Case sensitivity" });
	const sid = (search.details as { hits: Array<{ source_id: string }> }).hits[0]?.source_id ?? "";
	expect(sid).not.toBe("");
	await pi.call("research_read_source", { source_id: sid });

	// Revoke extraSourceDirs mid-session -> research_read_pdf_pages must immediately reject both source_id and path
	settings["pi-research"] = { extraSourceDirs: [] };
	await expect(pi.call("research_read_pdf_pages", { source_id: sid, pages: [1] })).rejects.toThrow(
		/must stay inside/i,
	);
	await expect(pi.call("research_read_pdf_pages", { path: pdfPath, pages: [1] })).rejects.toThrow(
		/must stay inside/i,
	);

	// On case-insensitive macOS/Windows volumes, lowercase cwd pointing to mixed-case extraSourceDirs must still refuse writes
	if (process.platform === "darwin" || process.platform === "win32") {
		const lowerLib = join(parent, "literature-pdfs");
		const piCaseVariant = fakePi({
			cwd: lowerLib,
			settings: { "pi-research": { extraSourceDirs: [mixedLib] } },
		});
		const sCase = await piCaseVariant.call("research_search_sources", { query: "Case sensitivity" });
		const idCase = (sCase.details as { hits: Array<{ source_id: string }> }).hits[0]?.source_id ?? "";
		expect(idCase).not.toBe("");
		await piCaseVariant.call("research_read_source", { source_id: idCase });
		await expect(
			piCaseVariant.call("research_deposit_research_note", {
				title: "Case Variant Write",
				markdown: "Must refuse case-variant write into extraSourceDirs",
				source_ids: [idCase],
			}),
		).rejects.toThrow(/extraSourceDirs/i);
	}
});
