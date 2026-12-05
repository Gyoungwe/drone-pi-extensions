import { readdir, readFile, stat } from "node:fs/promises";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { WorkerMessageHandler } from "pdfjs-dist/legacy/build/pdf.worker.mjs";
import { errnoCode, type SourceEntryKind, type SourceFiles } from "./evidence-sources.js";

// pdf.js disables worker threads in Node. Register its bundled handler so the
// published extension can read PDFs without relying on a host checkout's worker file.
(globalThis as { pdfjsWorker?: { WorkerMessageHandler: typeof WorkerMessageHandler } }).pdfjsWorker = {
	WorkerMessageHandler,
};

const MAX_PDF_BYTES = 32 * 1024 * 1024;

async function readPdfText(path: string): Promise<string> {
	const data = new Uint8Array(await readFile(path));
	const document = await getDocument({
		data,
		useWorkerFetch: false,
		disableFontFace: true,
		verbosity: 0,
	}).promise;
	const pages: string[] = [];
	try {
		for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
			const page = await document.getPage(pageNumber);
			const content = await page.getTextContent();
			const text = content.items
				.map((item) => ("str" in item ? item.str : ""))
				.join(" ")
				.replaceAll(/\s+/gu, " ")
				.trim();
			pages.push(`[[page:${pageNumber}]]${text ? `\n${text}` : ""}`);
			page.cleanup();
		}
	} finally {
		await document.cleanup();
	}
	return pages.join("\n\n");
}

const entryKind = (entry: { isFile(): boolean; isDirectory(): boolean }): SourceEntryKind =>
	entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "other";

/** Pi's source access: the local disk, with PDFs parsed in this process by the bundled pdf.js. */
export const nodeSourceFiles: SourceFiles = {
	async stat(path) {
		const info = await stat(path);
		return { kind: entryKind(info), size: info.size };
	},
	async list(path) {
		try {
			const entries = await readdir(path, { withFileTypes: true });
			return entries.map((entry) => ({ name: entry.name, kind: entryKind(entry) }));
		} catch (error) {
			if (errnoCode(error) === "ENOENT") return [];
			throw error;
		}
	},
	readText: (path) => readFile(path, "utf8"),
	readPdfText,
	maxPdfBytes: MAX_PDF_BYTES,
};
