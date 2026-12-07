import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { unconfiguredHint } from "./settings.js";

const EXPLICIT_KNOWLEDGE_DIRS = [".drone/knowledge", ".pi/drone/knowledge"] as const;
const IMPLICIT_KNOWLEDGE_DIRS = ["notes", ".pi/drone/inquiry/cards"] as const;
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_FILES = 500;
const MAX_FILE_BYTES = 256 * 1024;
const SNIPPET_MAX_CHARS = 700;

export interface WorkspaceFallbackContext {
	readonly cwd?: string;
	readonly isProjectTrusted?: () => boolean;
}

export interface WorkspaceFallbackHit {
	readonly path: string;
	readonly title: string;
	readonly line: number;
	readonly score: number;
	readonly text: string;
	readonly source: "workspace-local";
}

export interface WorkspaceFallbackStatus {
	readonly status: "configured";
	readonly mode: "workspace-local";
	readonly roots: readonly string[];
	readonly noteCount: number;
	readonly revision: number;
	readonly hint: string;
}

export interface WorkspaceFallbackSearchResult {
	readonly query: string;
	readonly mode: "workspace-local";
	readonly hits: readonly WorkspaceFallbackHit[];
	readonly local: {
		readonly status: "searched";
		readonly mode: "workspace-local";
		readonly hitCount: number;
		readonly scannedNotes: number;
		readonly roots: readonly string[];
	};
	readonly hint: string;
	readonly remoteFallback: { readonly status: "prompt" | "not-needed" };
}

interface ScannedNote {
	readonly relPath: string;
	readonly fullPath: string;
	readonly title: string;
	readonly content: string;
}

function isWithin(target: string, root: string): boolean {
	return target === root || target.startsWith(`${root}${sep}`);
}

function isWorkspaceTrusted(ctx: WorkspaceFallbackContext | undefined): boolean {
	if (typeof ctx?.isProjectTrusted === "function") return ctx.isProjectTrusted() === true;
	return true;
}

async function resolveSafeDir(trustedCwd: string, relDir: string): Promise<string | null> {
	const candidate = join(trustedCwd, relDir);
	try {
		const info = await lstat(candidate);
		if (info.isSymbolicLink() || !info.isDirectory()) return null;
		const resolved = await realpath(candidate);
		return isWithin(resolved, trustedCwd) ? resolved : null;
	} catch {
		return null;
	}
}

async function collectMarkdownPaths(
	dir: string,
	trustedCwd: string,
	depth: number,
	out: string[],
): Promise<void> {
	if (depth > MAX_SCAN_DEPTH || out.length >= MAX_SCAN_FILES) return;
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (out.length >= MAX_SCAN_FILES) break;
		if (entry.isSymbolicLink()) continue;
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			await collectMarkdownPaths(fullPath, trustedCwd, depth + 1, out);
			continue;
		}
		if (!entry.isFile() || !/\.(?:md|markdown)$/iu.test(entry.name)) continue;
		const resolved = await realpath(fullPath).catch(() => null);
		if (resolved && isWithin(resolved, trustedCwd)) out.push(resolved);
	}
}

function extractTitle(content: string, fallbackPath: string): string {
	const fmMatch = /^---\r?\n[\s\S]*?^title:\s*["']?([^\r\n"']+)["']?\s*$/mu.exec(content);
	if (fmMatch?.[1]?.trim()) return fmMatch[1].trim();
	const headingMatch = /^#\s+(.+)$/mu.exec(content);
	if (headingMatch?.[1]?.trim()) return headingMatch[1].trim();
	return basename(fallbackPath).replace(/\.(?:md|markdown)$/iu, "");
}

async function discoverFallbackNotes(
	cwd: string,
	ctx: WorkspaceFallbackContext | undefined,
): Promise<{ readonly roots: readonly string[]; readonly notes: readonly ScannedNote[] } | null> {
	if (!isWorkspaceTrusted(ctx)) return null;
	const trustedCwd = await realpath(cwd).catch(() => null);
	if (!trustedCwd) return null;

	const activeRoots: string[] = [];
	const filePaths: string[] = [];
	for (const relDir of EXPLICIT_KNOWLEDGE_DIRS) {
		const safeDir = await resolveSafeDir(trustedCwd, relDir);
		if (!safeDir) continue;
		activeRoots.push(relDir);
		await collectMarkdownPaths(safeDir, trustedCwd, 0, filePaths);
	}
	for (const relDir of IMPLICIT_KNOWLEDGE_DIRS) {
		const safeDir = await resolveSafeDir(trustedCwd, relDir);
		if (!safeDir) continue;
		const before = filePaths.length;
		await collectMarkdownPaths(safeDir, trustedCwd, 0, filePaths);
		if (filePaths.length > before) activeRoots.push(relDir);
	}
	if (activeRoots.length === 0) return null;

	const notes: ScannedNote[] = [];
	for (const fullPath of new Set(filePaths)) {
		const info = await lstat(fullPath).catch(() => null);
		if (!info || !info.isFile() || info.size > MAX_FILE_BYTES) continue;
		const content = await readFile(fullPath, "utf8").catch(() => null);
		if (content === null) continue;
		const relPath = relative(trustedCwd, fullPath).split(sep).join("/");
		notes.push({ relPath, fullPath, title: extractTitle(content, relPath), content });
	}
	return { roots: activeRoots, notes };
}

function tokenizeQuery(query: string): readonly string[] {
	const normalized = query.trim().toLowerCase();
	if (!normalized) return [];
	const parts = normalized.split(/[\s,.;:!?/\\()[\]{}"'`]+/u).filter((token) => token.length > 0);
	return [...new Set([normalized, ...parts])];
}

function scoreNote(note: ScannedNote, query: string, tokens: readonly string[]): WorkspaceFallbackHit | null {
	const lowerTitle = note.title.toLowerCase();
	const lowerContent = note.content.toLowerCase();
	const lowerQuery = query.trim().toLowerCase();
	let score = 0;
	if (lowerTitle.includes(lowerQuery)) score += 10;
	if (lowerContent.includes(lowerQuery)) score += 6;
	for (const token of tokens) {
		if (token === lowerQuery) continue;
		if (lowerTitle.includes(token)) score += 3;
		if (lowerContent.includes(token)) score += 1;
	}
	if (score === 0) return null;

	const lines = note.content.split(/\r?\n/u);
	let hitLine = 1;
	for (let i = 0; i < lines.length; i += 1) {
		const lowerLine = lines[i].toLowerCase();
		if (lowerLine.includes(lowerQuery) || tokens.some((token) => lowerLine.includes(token))) {
			hitLine = i + 1;
			break;
		}
	}
	const startIdx = Math.max(0, hitLine - 2);
	const snippet = lines
		.slice(startIdx, startIdx + 10)
		.join("\n")
		.trim()
		.slice(0, SNIPPET_MAX_CHARS);
	return {
		path: note.relPath,
		title: note.title,
		line: hitLine,
		score,
		text: snippet,
		source: "workspace-local",
	};
}

/** Report workspace-local fallback knowledge status when no external Obsidian Vault is bound. */
export async function getWorkspaceFallbackStatus(
	cwd: string,
	ctx?: WorkspaceFallbackContext,
): Promise<WorkspaceFallbackStatus | null> {
	const discovered = await discoverFallbackNotes(cwd, ctx);
	if (!discovered) return null;
	return {
		status: "configured",
		mode: "workspace-local",
		roots: discovered.roots,
		noteCount: discovered.notes.length,
		revision: 0,
		hint: unconfiguredHint(),
	};
}

/** Full-text search over trusted workspace-local Markdown knowledge cards when no Vault is bound. */
export async function searchWorkspaceFallbackKnowledge(
	cwd: string,
	ctx: WorkspaceFallbackContext | undefined,
	query: string,
	limit: number,
): Promise<WorkspaceFallbackSearchResult | null> {
	const discovered = await discoverFallbackNotes(cwd, ctx);
	if (!discovered) return null;
	const tokens = tokenizeQuery(query);
	const hits = discovered.notes
		.map((note) => scoreNote(note, query, tokens))
		.filter((hit): hit is WorkspaceFallbackHit => hit !== null)
		.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
		.slice(0, limit);
	return {
		query,
		mode: "workspace-local",
		hits,
		local: {
			status: "searched",
			mode: "workspace-local",
			hitCount: hits.length,
			scannedNotes: discovered.notes.length,
			roots: discovered.roots,
		},
		hint: unconfiguredHint(),
		remoteFallback: { status: hits.length < limit ? "prompt" : "not-needed" },
	};
}
