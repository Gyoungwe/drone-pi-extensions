import { randomUUID } from "node:crypto";
import { readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { VaultCategoryRegistry } from "./category-registry.js";
import {
	allowedSegment,
	inspectNote,
	MAX_NOTE_BYTES,
	readNoteFile,
	safeNotePath,
	validateNote,
} from "./files.js";
import { parseFrontmatter } from "./ingest-frontmatter.js";
import { noteCategory } from "./note-category.js";

/** Rewrites or inserts top-level `category:` in YAML frontmatter without corrupting other fields or body. */
export function rewriteFrontmatterCategory(text: string, targetId: string): string | null {
	const parsed = parseFrontmatter(text);
	if (!parsed.data) return null;
	const hasCat = typeof parsed.data.category === "string" && parsed.data.category.trim().length > 0;
	const hasType = typeof parsed.data.type === "string" && parsed.data.type.trim().length > 0;
	if (!hasCat && !hasType) return null;
	const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
	const source = bom ? text.slice(1) : text;
	const newline = source.includes("\r\n") ? "\r\n" : "\n";
	const match = source.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(---|\.\.\.)[ \t]*(?:\r?\n|$)/);
	if (!match) return null;
	const headerLines = (match[1] ?? "").split(/\r?\n/);
	const yamlVal = /^(?:true|false|null|~)$/i.test(targetId) ? JSON.stringify(targetId) : targetId;
	const catIdx = headerLines.findIndex((line) => /^category\s*:/i.test(line));
	if (catIdx >= 0) {
		headerLines[catIdx] = `category: ${yamlVal}`;
		while (catIdx + 1 < headerLines.length && /^[ \t]+/.test(headerLines[catIdx + 1] ?? ""))
			headerLines.splice(catIdx + 1, 1);
	} else {
		const typeIdx = headerLines.findIndex((line) => /^type\s*:/i.test(line));
		headerLines.splice(typeIdx >= 0 ? typeIdx + 1 : headerLines.length, 0, `category: ${yamlVal}`);
	}
	const updated = `${bom}---${newline}${headerLines.join(newline)}${newline}${match[2] ?? "---"}${newline}${source.slice(match[0].length)}`;
	const check = parseFrontmatter(updated);
	return !check.errors.length && check.data?.category === targetId ? updated : null;
}

async function walkMarkdownPaths(vaultReal: string, relDir = "", out: string[] = []): Promise<string[]> {
	const entries = await readdir(relDir ? join(vaultReal, relDir) : vaultReal, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isSymbolicLink() || !allowedSegment(entry.name)) continue;
		const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
		if (entry.isDirectory()) await walkMarkdownPaths(vaultReal, rel, out);
		else if (entry.isFile() && entry.name.endsWith(".md")) out.push(rel);
	}
	return out;
}

async function readRewritableNote(vaultReal: string, relPath: string) {
	try {
		validateNote(relPath);
		const meta = await inspectNote(vaultReal, relPath);
		if (meta.stat.size > MAX_NOTE_BYTES) return null;
		return await readNoteFile(vaultReal, relPath);
	} catch {
		return null;
	}
}

/** Atomically rewrites regular Vault notes belonging to `sourceId` to `category: <targetId>` with read-back. */
export async function rewriteMergedNotes(
	vaultReal: string,
	sourceId: string,
	targetId: string,
	beforeRegistry: VaultCategoryRegistry,
): Promise<{ rewritten: number; skipped: number; rewrittenPaths: string[] }> {
	let rewritten = 0;
	let skipped = 0;
	const rewrittenPaths: string[] = [];
	for (const relPath of await walkMarkdownPaths(vaultReal)) {
		const note = await readRewritableNote(vaultReal, relPath);
		if (!note || noteCategory({ path: relPath, body: note.text }, beforeRegistry) !== sourceId) continue;
		const updated = rewriteFrontmatterCategory(note.text, targetId);
		if (!updated || updated === note.text) {
			skipped++;
			continue;
		}
		const currentMeta = await inspectNote(vaultReal, relPath);
		if (currentMeta.signature !== note.signature) {
			skipped++;
			continue;
		}
		const full = await safeNotePath(vaultReal, relPath);
		const tmp = join(dirname(full), `.${randomUUID()}.tmp`);
		try {
			await writeFile(tmp, updated, { encoding: "utf8", flag: "wx" });
			await rename(tmp, full);
		} catch (error) {
			await unlink(tmp).catch(() => undefined);
			throw error;
		}
		const verified = await readNoteFile(vaultReal, relPath);
		if (verified.text !== updated || parseFrontmatter(verified.text).data?.category !== targetId)
			throw new Error(`Rewritten note read-back verification failed: ${relPath}`);
		rewritten++;
		rewrittenPaths.push(relPath);
	}
	return { rewritten, skipped, rewrittenPaths };
}
