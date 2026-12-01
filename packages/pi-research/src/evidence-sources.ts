import { createHash } from "node:crypto";
import { extname, join, relative, resolve, sep } from "node:path";
import { parseFrontmatter, sourceId, titleOf } from "./evidence-loop-parse.js";
import type { Context } from "./research-loop-tool.js";

const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_RESULTS = 12;
const SOURCE_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".pdf"]);

export type SourceRecord = {
	id: string;
	root: string;
	path: string;
	relativePath: string;
	title: string;
	uri: string;
	doi: string | null;
	text: string;
	hash: string;
};

export type ReadRange = {
	receiptId: string;
	readText: string;
	startLine: number;
	endLine: number;
	pageStart?: number;
	pageEnd?: number;
	readAt: string;
};
export type ReadReceipt = SourceRecord & ReadRange & { ranges: readonly ReadRange[] };

export type ResearchState = {
	index: Map<string, SourceRecord>;
	reads: Map<string, ReadReceipt>;
	searches: number;
	deposits: number;
};

export type SourceEntryKind = "file" | "directory" | "other";

/**
 * Read-only access to source files by absolute path. Pi reads the disk directly; a Drone Desktop
 * managed session has no file access of its own and reads through the host instead.
 */
export interface SourceFiles {
	/** The entry's kind and size; rejects with code ENOENT when nothing exists at the path. */
	stat(path: string): Promise<{ kind: SourceEntryKind; size: number }>;
	/** Directory entries; a missing directory has none. */
	list(path: string): Promise<{ name: string; kind: SourceEntryKind }[]>;
	readText(path: string): Promise<string>;
	/** A PDF's text with a `[[page:N]]` marker before each page. */
	readPdfText(path: string): Promise<string>;
	/** The largest PDF `readPdfText` accepts. */
	readonly maxPdfBytes: number;
}

export const errnoCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export function contained(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target));
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.includes(sep + sep));
}

export async function walkSources(files: SourceFiles, root: string, out: string[] = []): Promise<string[]> {
	const entries = await files.list(root);
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.name.startsWith(".")) continue;
		const path = join(root, entry.name);
		if (entry.kind === "directory") await walkSources(files, path, out);
		else if (entry.kind === "file" && SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase()))
			out.push(path);
		if (out.length >= MAX_RESULTS * 4) break;
	}
	return out;
}

export async function readSource(
	files: SourceFiles,
	root: string,
	path: string,
): Promise<SourceRecord | null> {
	const info = await files.stat(path);
	const isPdf = extname(path).toLowerCase() === ".pdf";
	const maxBytes = isPdf ? files.maxPdfBytes : MAX_SOURCE_BYTES;
	if (info.kind !== "file" || info.size > maxBytes) return null;
	const text = isPdf ? await files.readPdfText(path) : await files.readText(path);
	const { fields, body } = parseFrontmatter(text);
	const relativePath = relative(root, path).split(sep).join("/");
	const id = sourceId(relativePath, fields, text);
	return {
		id,
		root,
		path,
		relativePath,
		title: titleOf(path, fields, body),
		uri:
			fields.uri ||
			fields.url ||
			(fields.doi ? `https://doi.org/${fields.doi}` : isPdf ? relativePath : `source://${id}`),
		doi: fields.doi || null,
		text,
		hash: createHash("sha256").update(text).digest("hex"),
	};
}

export async function sourceRoot(files: SourceFiles, ctx: Context, sourceDir?: unknown): Promise<string> {
	const cwd = resolve(String(ctx?.cwd || process.cwd()));
	const candidate = resolve(
		cwd,
		String(sourceDir || process.env.DRONE_RESEARCH_SOURCE_DIR || "research-sources"),
	);
	if (!contained(cwd, candidate)) throw new Error("source_dir must stay inside the current workspace");
	await files.stat(candidate).catch((error: unknown) => {
		if (errnoCode(error) === "ENOENT")
			throw new Error(`source_dir does not exist: ${relative(cwd, candidate)}`);
		throw error;
	});
	return candidate;
}

/** The session's read receipts for `ids`, after re-reading each source to check it is unchanged. */
export async function currentReads(
	files: SourceFiles,
	state: ResearchState,
	ids: readonly string[],
	reportChange: () => Promise<void>,
): Promise<ReadReceipt[]> {
	const result: ReadReceipt[] = [];
	for (const id of ids) {
		const receipt = state.reads.get(id);
		if (!receipt) throw new Error("Every source_id must have an observed read receipt");
		const current = await readSource(files, receipt.root, receipt.path);
		if (!current || current.hash !== receipt.hash) {
			state.reads.delete(id);
			await reportChange();
			throw new Error("Source changed since reading; search and read its current version");
		}
		result.push(receipt);
	}
	return result;
}
