import { stripBom } from "@gyoungwe/node-runtime/json-guard";
import { detect } from "chardet";
import { parseDocument } from "yaml";
import { parseFrontmatter } from "./ingest-frontmatter.js";
import { contentHash, identityKeys, normalizeIdentity } from "./ingest-identity.js";
import { finding, type HealthFinding } from "./kb-health-catalog.js";
import { looksLikeFileName, noteDisplayTitle } from "./note-title.js";

/** One `[[…]]` or `![[…]]` the orchestrator resolves against the whole Vault. */
export interface NoteWikiLink {
	target: string;
	embed: boolean;
	line: number;
}

/** What one note says about itself; links are resolved later against every note. */
export interface NoteHealth {
	findings: HealthFinding[];
	links: NoteWikiLink[];
	identities: string[];
	contentHash: string;
}

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** UTF-8 when it decodes strictly; otherwise the chardet guess, decoded by the runtime's TextDecoder. */
export function decodeNote(bytes: Uint8Array): { text: string; encoding: string | null } {
	try {
		return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), encoding: null };
	} catch {
		const encoding = detect(bytes) ?? "unknown";
		try {
			return { text: new TextDecoder(encoding).decode(bytes), encoding };
		} catch {
			// The guess names no decoder the runtime has; the report still says the file is not UTF-8.
			return { text: new TextDecoder("utf-8").decode(bytes), encoding };
		}
	}
}

function frontmatterFindings(path: string, text: string): HealthFinding[] {
	const open = /^---[ \t]*\r?\n/u.exec(text);
	if (!open) return [];
	const rest = text.slice(open[0].length);
	const close = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/mu.exec(rest);
	if (!close) return [finding(path, "frontmatter-unclosed", { line: 1 })];
	const error = parseDocument(rest.slice(0, close.index)).errors[0];
	if (error) {
		const line = (error.linePos?.[0]?.line ?? 1) + 1;
		return [
			finding(path, "frontmatter-syntax", { line, detail: `${error.code}: ${error.message.split("\n")[0]}` }),
		];
	}
	const restricted = parseFrontmatter(text).errors[0];
	return restricted ? [finding(path, "frontmatter-restricted", { line: 1, detail: restricted })] : [];
}

function wikiLinks(path: string, text: string, out: HealthFinding[]): NoteWikiLink[] {
	const links: NoteWikiLink[] = [];
	for (const match of text.matchAll(/(!?)\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/gu)) {
		const target = (match[2] ?? "").trim();
		const line = lineAt(text, match.index);
		if (/^\.\.?\//u.test(target)) out.push(finding(path, "relative-wikilink", { line, detail: target }));
		else if (target) links.push({ target, embed: match[1] === "!", line });
	}
	return links;
}

function markdownLinks(path: string, text: string, out: HealthFinding[]): void {
	for (const match of text.matchAll(/(?<!!)\[[^\]\n]*\]\(([^)\s]+)\)/gu)) {
		const target = match[1] ?? "";
		if (/^[a-z][a-z0-9+.-]*:|^#|^\//iu.test(target)) continue;
		const line = lineAt(text, match.index);
		if (/\.md(?:#.*)?$/iu.test(target))
			out.push(finding(path, "relative-markdown-link", { line, detail: target }));
		if (/%[0-9a-f]{2}/iu.test(target))
			out.push(finding(path, "notion-escaped-link", { line, detail: target }));
	}
}

function identities(text: string): string[] {
	const data = parseFrontmatter(text).data;
	const fromFields = identityKeys(normalizeIdentity(data ?? {}));
	// The graph's own rule: a `doi:` / `pmid:` / `arxiv:` line anywhere at the start of a line.
	const line = text.match(/^(doi|pmid|arxiv)\s*:\s*([^\s#]+)\s*$/imu);
	const fromLine = line ? identityKeys(normalizeIdentity({ [line[1]?.toLowerCase() ?? ""]: line[2] })) : [];
	return [...new Set([...fromFields, ...fromLine])];
}

/** Reads one note's bytes for encoding, frontmatter, title, link syntax and import traces. */
export function analyseNote(path: string, bytes: Uint8Array): NoteHealth {
	const findings: HealthFinding[] = [];
	const { text: decoded, encoding } = decodeNote(bytes);
	if (encoding) findings.push(finding(path, "non-utf8", { detail: encoding }));
	const text = stripBom(decoded);
	if (text !== decoded) findings.push(finding(path, "bom", { line: 1 }));
	const crlf = text.indexOf("\r\n");
	if (crlf >= 0) findings.push(finding(path, "crlf", { line: lineAt(text, crlf) }));
	findings.push(...frontmatterFindings(path, text));
	if (looksLikeFileName(noteDisplayTitle(text, path))) findings.push(finding(path, "untitled"));
	const property = /^[ \t]*(?:- )?[A-Za-z][\w-]*:: \S/mu.exec(text);
	if (property) findings.push(finding(path, "logseq-properties", { line: lineAt(text, property.index) }));
	const links = wikiLinks(path, text, findings);
	markdownLinks(path, text, findings);
	return { findings, links, identities: identities(text), contentHash: contentHash(text) };
}
