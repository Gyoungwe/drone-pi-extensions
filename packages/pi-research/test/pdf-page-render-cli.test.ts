import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { validateCliPdfPath } from "../src/pdf-page-render-cli.js";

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

it("validateCliPdfPath enforces allowedRoots, symlink escape, and 100 MiB size cap", async () => {
	const { cwd, pdfPath } = await createTempPdf("ok.pdf");
	const { pdfPath: outsidePdf } = await createTempPdf("outside.pdf");
	const linkPath = join(cwd, "escape.pdf");
	await symlink(outsidePdf, linkPath);

	expect(await validateCliPdfPath(pdfPath, [cwd])).toContain("ok.pdf");
	await expect(validateCliPdfPath(linkPath, [cwd])).rejects.toThrow(/escapes allowed roots/i);
	await expect(validateCliPdfPath("relative.pdf", [cwd])).rejects.toThrow(/absolute \.pdf/i);

	const hugePath = join(cwd, "huge.pdf");
	await writeFile(hugePath, Buffer.from("%PDF-1.4\n", "utf8"));
	await truncate(hugePath, 100 * 1024 * 1024 + 1);
	await expect(validateCliPdfPath(hugePath, [cwd])).rejects.toThrow(/100 MiB/i);
});
