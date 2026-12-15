import { extname, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { canonicalWorkspaceId, isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { normalize, parseFrontmatter, sourceId, titleOf } from "./evidence-loop-parse.js";
import { expandTilde, isFilesystemRoot, isSensitiveSourcePath } from "./extra-source-dirs.js";
import type { Context } from "./research-loop-tool.js";

const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_RESULTS = 12;
export const MAX_READ_CANDIDATES = MAX_RESULTS * 4;
const MAX_DISCOVERY_FILES = 2000;
const FALLBACK_CONTENT_SCAN = 24;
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
};

export type SourceEntryKind = "file" | "directory" | "other";

/**
 * Read-only access to source files by absolute path; Pi reads the local disk (`nodeSourceFiles`).
 */
export interface SourceFiles {
	/** The entry's kind and size; rejects with code ENOENT when nothing exists at the path. */
	stat(path: string): Promise<{ kind: SourceEntryKind; size: number }>;
	/** Directory entries; a missing directory has none. */
	list(path: string): Promise<{ name: string; kind: SourceEntryKind }[]>;
	readText(path: string): Promise<string>;
	/** A PDF's text with a `[[page:N]]` marker before each page. */
	readPdfText(path: string): Promise<string>;
	/** Canonical realpath for symlink containment checks; optional for virtual test doubles. */
	realpath?(path: string): Promise<string>;
	/** The largest PDF `readPdfText` accepts. */
	readonly maxPdfBytes: number;
}

export const errnoCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export function contained(root: string, target: string): boolean {
	return isPathWithin(target, root);
}

export async function walkSources(
	files: SourceFiles,
	root: string,
	out: string[] = [],
	maxFiles = MAX_DISCOVERY_FILES,
): Promise<string[]> {
	const entries = await files.list(root);
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.name.startsWith(".")) continue;
		const path = join(root, entry.name);
		if (entry.kind === "directory") await walkSources(files, path, out, maxFiles);
		else if (entry.kind === "file" && SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase()))
			out.push(path);
		if (out.length >= maxFiles) break;
	}
	return out;
}

/** Bounds full-text reads on large libraries (e.g. 500+ PDFs) by prioritizing path/filename hits. */
export function selectCandidatePaths(
	root: string,
	paths: readonly string[],
	words: readonly string[],
	maxCandidates = MAX_READ_CANDIDATES,
): string[] {
	if (paths.length <= maxCandidates) return [...paths];
	if (!words.length) return paths.slice(0, maxCandidates);
	const matched: Array<{ path: string; rel: string; score: number }> = [];
	for (const path of paths) {
		const rel = relative(root, path).split(sep).join("/");
		const haystack = normalize(rel);
		const score = words.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
		if (score > 0) matched.push({ path, rel, score });
	}
	if (matched.length === 0) return paths.slice(0, Math.min(maxCandidates, FALLBACK_CONTENT_SCAN));
	return matched
		.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
		.slice(0, maxCandidates)
		.map((item) => item.path);
}

export async function readSource(
	files: SourceFiles,
	root: string,
	path: string,
): Promise<SourceRecord | null> {
	const realRoot = files.realpath ? await files.realpath(root) : resolve(root);
	const realPath = files.realpath ? await files.realpath(path) : resolve(path);
	if (!contained(realRoot, realPath) || isSensitiveSourcePath(realPath)) return null;
	const info = await files.stat(realPath);
	const isPdf = extname(realPath).toLowerCase() === ".pdf";
	const maxBytes = isPdf ? files.maxPdfBytes : MAX_SOURCE_BYTES;
	if (info.kind !== "file" || info.size > maxBytes) return null;
	const text = isPdf ? await files.readPdfText(realPath) : await files.readText(realPath);
	const { fields, body } = parseFrontmatter(text);
	const relativePath = relative(realRoot, realPath).split(sep).join("/");
	const id = sourceId(relativePath, fields, text);
	return {
		id,
		root: realRoot,
		path: realPath,
		relativePath,
		title: titleOf(realPath, fields, body),
		uri:
			fields.uri ||
			fields.url ||
			(fields.doi ? `https://doi.org/${fields.doi}` : isPdf ? relativePath : `source://${id}`),
		doi: fields.doi || null,
		text,
		hash: sha256Hex(text),
	};
}

async function resolveExplicitSourceRoot(
	files: SourceFiles,
	cwd: string,
	realCwd: string,
	rawDir: string,
	getExtraDirs: () => readonly string[],
): Promise<string> {
	if (rawDir.includes("\0")) throw new Error("source_dir must not contain NUL bytes");
	const candidate = resolve(cwd, expandTilde(rawDir));
	let realCandidate: string;
	try {
		realCandidate = files.realpath ? await files.realpath(candidate) : candidate;
	} catch (error) {
		if (errnoCode(error) === "ENOENT") {
			const extraDirs = contained(cwd, candidate) || contained(realCwd, candidate) ? [] : getExtraDirs();
			if (![cwd, realCwd, ...extraDirs].some((root) => contained(root, candidate))) {
				throw new Error("source_dir must stay inside the current workspace or configured extraSourceDirs");
			}
			const label = contained(cwd, candidate) ? relative(cwd, candidate) : candidate;
			throw new Error(`source_dir does not exist: ${label}`);
		}
		throw error;
	}
	const inWorkspace = contained(realCwd, realCandidate);
	if (!inWorkspace && !getExtraDirs().some((root) => contained(root, realCandidate))) {
		throw new Error("source_dir must stay inside the current workspace or configured extraSourceDirs");
	}
	if (isFilesystemRoot(realCandidate) || isSensitiveSourcePath(realCandidate)) {
		throw new Error("source_dir refuses sensitive system or credential paths");
	}
	const info = await files.stat(realCandidate);
	if (info.kind !== "directory") throw new Error("source_dir must be a directory");
	return realCandidate;
}

export async function sourceRoot(
	files: SourceFiles,
	ctx: Context,
	sourceDir: unknown,
	extraDirs: readonly string[] = [],
): Promise<string> {
	const cwd = resolve(String(ctx?.cwd || process.cwd()));
	const realCwd = files.realpath ? await files.realpath(cwd).catch(() => cwd) : cwd;
	return resolveExplicitSourceRoot(files, cwd, realCwd, String(sourceDir), () => extraDirs);
}

/** Resolves explicit `source_dir` or merges workspace default with `extraSourceDirs` (falling back if absent). */
export async function resolveSearchRoots(
	files: SourceFiles,
	ctx: Context,
	sourceDir: unknown,
	defaultSourceDir: () => string,
	extraSourceDirs: () => readonly string[] = () => [],
): Promise<string[]> {
	const cwd = resolve(String(ctx?.cwd || process.cwd()));
	const realCwd = files.realpath ? await files.realpath(cwd).catch(() => cwd) : cwd;
	const explicit = typeof sourceDir === "string" && sourceDir.trim() ? sourceDir.trim() : undefined;
	if (explicit) return [await resolveExplicitSourceRoot(files, cwd, realCwd, explicit, extraSourceDirs)];

	const extraDirs = extraSourceDirs();
	const roots: string[] = [];
	const seen = new Set<string>();
	const addRoot = (dir: string) => {
		const key = canonicalWorkspaceId(dir);
		if (seen.has(key)) return;
		seen.add(key);
		roots.push(dir);
	};
	try {
		addRoot(await resolveExplicitSourceRoot(files, cwd, realCwd, defaultSourceDir(), () => extraDirs));
	} catch (error) {
		if (
			!extraDirs.length ||
			!(error instanceof Error) ||
			!error.message.startsWith("source_dir does not exist:")
		) {
			throw error;
		}
	}
	for (const dir of extraDirs) addRoot(dir);
	return roots;
}

/** Verifies `root` is inside `cwd` or `extraDirs` and `path` stays inside `root` after symlink resolution. */
export async function assertAllowedSourcePath(
	files: SourceFiles,
	cwd: string,
	root: string,
	path: string,
	getExtraDirs: () => readonly string[] = () => [],
): Promise<{ realRoot: string; realPath: string }> {
	const realCwd = files.realpath ? await files.realpath(cwd).catch(() => resolve(cwd)) : resolve(cwd);
	const realRoot = files.realpath ? await files.realpath(root) : resolve(root);
	const realPath = files.realpath ? await files.realpath(path) : resolve(path);
	const rootAllowed =
		contained(realCwd, realRoot) || getExtraDirs().some((allowed) => contained(allowed, realRoot));
	if (
		!rootAllowed ||
		!contained(realRoot, realPath) ||
		isFilesystemRoot(realRoot) ||
		isSensitiveSourcePath(realRoot) ||
		isSensitiveSourcePath(realPath)
	) {
		throw new Error("source path escapes allowed source roots");
	}
	return { realRoot, realPath };
}

/** The session's read receipts for `ids`, after re-reading each source to check it is unchanged. */
export async function currentReads(
	files: SourceFiles,
	state: ResearchState,
	ids: readonly string[],
	reportChange: () => Promise<void>,
	cwd?: string,
	getExtraDirs: () => readonly string[] = () => [],
): Promise<ReadReceipt[]> {
	const result: ReadReceipt[] = [];
	for (const id of ids) {
		const receipt = state.reads.get(id);
		if (!receipt) throw new Error("Every source_id must have an observed read receipt");
		const checked = cwd
			? await assertAllowedSourcePath(files, cwd, receipt.root, receipt.path, getExtraDirs).catch(() => null)
			: { realRoot: receipt.root, realPath: receipt.path };
		const current = checked
			? await readSource(files, checked.realRoot, checked.realPath).catch(() => null)
			: null;
		if (!current || current.hash !== receipt.hash) {
			state.reads.delete(id);
			await reportChange();
			throw new Error("Source changed since reading; search and read its current version");
		}
		result.push(receipt);
	}
	return result;
}
