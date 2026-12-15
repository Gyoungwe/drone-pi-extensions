import { readdir, readFile, stat } from "node:fs/promises";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { WorkerMessageHandler } from "pdfjs-dist/legacy/build/pdf.worker.mjs";
import { errnoCode, type SourceEntryKind, type SourceFiles } from "./evidence-sources.js";
import { nativeRealpath } from "./extra-source-dirs.js";

// pdf.js disables worker threads in Node. Register its bundled handler so the
// published extension can read PDFs without relying on a host checkout's worker file.
(globalThis as { pdfjsWorker?: { WorkerMessageHandler: typeof WorkerMessageHandler } }).pdfjsWorker = {
	WorkerMessageHandler,
};

const MAX_PDF_BYTES = 32 * 1024 * 1024;
const LOW_TEXT_DENSITY_CHARS = 80;

interface PdfTextItemLike {
	str: string;
	hasEOL?: boolean;
	transform?: readonly number[];
	height?: number;
}

function asPdfTextItem(raw: unknown): PdfTextItemLike | undefined {
	if (!raw || typeof raw !== "object" || !("str" in raw)) return undefined;
	const item = raw as Record<string, unknown>;
	if (typeof item.str !== "string") return undefined;
	return {
		str: item.str,
		hasEOL: item.hasEOL === true,
		transform: Array.isArray(item.transform) ? (item.transform as readonly number[]) : undefined,
		height: typeof item.height === "number" && item.height > 0 ? item.height : undefined,
	};
}

function itemHeight(item: PdfTextItemLike): number | undefined {
	if (item.height !== undefined) return item.height;
	const scaleY = item.transform?.[3];
	return typeof scaleY === "number" && Number.isFinite(scaleY) && scaleY !== 0 ? Math.abs(scaleY) : undefined;
}

function appendToken(current: string, token: string): string {
	if (!token) return current;
	if (!current) return token;
	if (/\s$/u.test(current) || /^\s/u.test(token)) return `${current}${token}`;
	return `${current} ${token}`;
}

/** Reconstruct natural lines and paragraph breaks from pdf.js text items using hasEOL and Y coordinates. */
export function formatPdfPageLines(items: readonly unknown[]): string {
	const lines: string[] = [];
	let current = "";
	let prevY: number | undefined;
	let prevHeight: number | undefined;

	const flush = () => {
		const cleaned = current.replaceAll(/[ \t]+/gu, " ").trim();
		if (cleaned) lines.push(cleaned);
		current = "";
	};

	for (const raw of items) {
		const item = asPdfTextItem(raw);
		if (!item) continue;
		const hasVisibleText = item.str.trim().length > 0;
		const rawY = item.transform?.[5];
		const y = typeof rawY === "number" && Number.isFinite(rawY) ? rawY : undefined;
		const height = itemHeight(item);
		if (hasVisibleText && y !== undefined && prevY !== undefined) {
			const dy = Math.abs(y - prevY);
			const baseHeight = prevHeight ?? height ?? 10;
			if (dy > Math.max(2, baseHeight * 0.45)) {
				flush();
				if (dy > Math.max(14, baseHeight * 1.75) && lines.length > 0 && lines.at(-1) !== "") {
					lines.push("");
				}
			}
		}
		current = appendToken(current, item.str);
		if (hasVisibleText && y !== undefined) prevY = y;
		if (hasVisibleText && height !== undefined) prevHeight = height;
		if (item.hasEOL) flush();
	}
	flush();
	while (lines.length > 0 && lines.at(-1) === "") lines.pop();
	return lines.join("\n");
}

async function readPdfText(path: string): Promise<string> {
	const data = new Uint8Array(await readFile(path));
	const document = await getDocument({
		data,
		useWorkerFetch: false,
		disableFontFace: true,
		verbosity: 0,
	}).promise;
	const pages: string[] = [];
	const lowDensityPages: number[] = [];
	try {
		for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
			const page = await document.getPage(pageNumber);
			const content = await page.getTextContent();
			const text = formatPdfPageLines(content.items);
			const nonWhitespaceChars = text.replaceAll(/\s+/gu, "").length;
			if (nonWhitespaceChars < LOW_TEXT_DENSITY_CHARS) lowDensityPages.push(pageNumber);
			pages.push(`[[page:${pageNumber}]]${text ? `\n${text}` : ""}`);
			page.cleanup();
		}
	} finally {
		await document.cleanup();
	}
	const body = pages.join("\n\n");
	if (lowDensityPages.length === 0) return body;
	const visualHint = `[visual_recommended: pages ${lowDensityPages.join(", ")} — low text density or scanned/figure-heavy; use research_read_pdf_pages to inspect visually]`;
	return `${visualHint}\n\n${body}`;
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
	realpath: (path) => nativeRealpath(path),
	maxPdfBytes: MAX_PDF_BYTES,
};
