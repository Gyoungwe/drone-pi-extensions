import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	isSensitivePdfPath,
	registerPdfPageCliFallback,
	validateCliPdfPath,
} from "../src/pdf-page-render-cli.js";
import { getPdfCliFallbackBridge } from "../src/pdf-page-render-contract.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function createTempPdf(name = "paper.pdf") {
	const cwd = await mkdtemp(join(tmpdir(), "pi-research-pdf-cli-"));
	dirs.push(cwd);
	const pdfPath = join(cwd, name);
	await writeFile(pdfPath, Buffer.from("%PDF-1.4\n%fixture\n%%EOF\n", "utf8"));
	return { cwd, pdfPath };
}

it("validateCliPdfPath enforces allowedRoots, symlink escape, PDF header, and 100 MiB size cap", async () => {
	const { cwd, pdfPath } = await createTempPdf("ok.PDF");
	const { pdfPath: outsidePdf } = await createTempPdf("outside.pdf");
	const linkPath = join(cwd, "escape.pdf");
	await symlink(outsidePdf, linkPath);

	expect(await validateCliPdfPath(pdfPath, [cwd])).toContain("ok.PDF");
	await expect(validateCliPdfPath(pdfPath)).rejects.toThrow(/non-empty allowedRoots/i);
	await expect(validateCliPdfPath(pdfPath, [])).rejects.toThrow(/non-empty allowedRoots/i);
	await expect(validateCliPdfPath(pdfPath, ["/"])).rejects.toThrow(/escapes allowed roots/i);
	await expect(validateCliPdfPath(linkPath, [cwd])).rejects.toThrow(/escapes allowed roots/i);
	await expect(validateCliPdfPath("relative.pdf", [cwd])).rejects.toThrow(/absolute \.pdf/i);

	const spoofPath = join(cwd, "spoof.pdf");
	await writeFile(spoofPath, Buffer.from("not a pdf", "utf8"));
	await expect(validateCliPdfPath(spoofPath, [cwd])).rejects.toThrow(/%PDF-/i);

	const hugePath = join(cwd, "huge.pdf");
	await writeFile(hugePath, Buffer.from("%PDF-1.4\n", "utf8"));
	await truncate(hugePath, 100 * 1024 * 1024 + 1);
	await expect(validateCliPdfPath(hugePath, [cwd])).rejects.toThrow(/100 MiB/i);
});

it("blocks case-insensitive/Windows sensitive paths and prevents CLI bridge hijacking", async () => {
	const fakeHome = "/Users/researcher";
	expect(await isSensitivePdfPath("/ETC/secret.pdf", fakeHome)).toBe(true);
	expect(await isSensitivePdfPath("/private/etc/secret.pdf", fakeHome)).toBe(true);
	expect(await isSensitivePdfPath(`${fakeHome}/.SSH/id.pdf`, fakeHome)).toBe(true);
	expect(await isSensitivePdfPath(`${fakeHome}/.pi/agent/auth.json`, fakeHome)).toBe(true);
	expect(await isSensitivePdfPath("C:\\Windows\\System32\\secret.pdf", fakeHome)).toBe(true);
	expect(await isSensitivePdfPath(`${fakeHome}/Documents/paper.pdf`, fakeHome)).toBe(false);

	const events = {};
	const bridge = getPdfCliFallbackBridge();
	registerPdfPageCliFallback({ events }, async () => ({
		stdout: Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		),
	}));
	// Write-once bridge must refuse post-registration hijack
	expect(
		bridge.register(events, async () => ({
			v: 1,
			ok: true,
			pages: [],
		})),
	).toBe(false);
	// Direct invocation without allowedRoots must fail closed
	const res = await bridge.invoke(events, {
		v: 1,
		path: "/etc/passwd.pdf",
		pages: [1],
		dpi: 150,
		maxEdgePx: 1568,
		format: "png",
		quality: 0.85,
	});
	expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/allowedRoots/i) });
});
