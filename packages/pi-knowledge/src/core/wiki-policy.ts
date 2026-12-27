import { createHash } from "node:crypto";
import { stripBom } from "@gyoungwe/node-runtime/json-guard";
import { allowedSegment } from "./files.js";

export const MANAGED_START = "<!-- pi-agent:managed:start -->";
export const MANAGED_END = "<!-- pi-agent:managed:end -->";
export const MAX_PENDING_WIKI_PROPOSALS = 100;
export const WIKI_PROPOSAL_MAX_AGE = 24 * 60 * 60 * 1000;

export function checkWikiProposalId(id: unknown): void {
	if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid Wiki proposal id");
}

export interface WikiProposalShape {
	id: unknown;
	vaultId: unknown;
	bindingRevision: unknown;
	project: unknown;
	path: unknown;
	title: unknown;
	rationale: unknown;
	createdAt: unknown;
	before: unknown;
	after: unknown;
	sources: unknown;
}

export interface ManagedParts {
	start: number;
	end: number;
	body: string;
}

export function validateSpecialistHtml(html: unknown): string {
	if (typeof html !== "string" || html.length > 64_000 || !/<html\b/i.test(html) || !/<body\b/i.test(html))
		throw new Error("Explainer must be one bounded HTML document");
	if (
		/<(?:script|iframe|frame|object|embed|base|form|link)\b|\bon[a-z]+\s*=|<meta\b[^>]*http-equiv\s*=|javascript\s*:|@import|url\s*\(/i.test(
			html,
		)
	)
		throw new Error("Explainer must be static and self-contained; active content was refused");
	if (/\bsrc\s*=\s*(?!["']?data:image\/)["']?[^\s>]/i.test(html))
		throw new Error("Explainer external resources are not allowed");
	return html;
}

export function checkSources(paths: unknown, accepts: (paths: unknown[], index: number) => boolean): void {
	if (!Array.isArray(paths) || !paths.length || paths.length > 12)
		throw Object.assign(
			new Error(
				"source_paths: supply 1–12 Vault-relative Markdown notes already read this turn (or pass workspace_sources for project workspace reference files)",
			),
			{
				code: "source-note-required",
				field: "source_paths",
				retryable: false,
			},
		);
	for (let index = 0; index < paths.length; index++) {
		if (!accepts(paths, index)) {
			throw Object.assign(
				new Error(
					`source_paths[${index}]: expected a Vault-relative Markdown source note (for example Library/Papers/source.md), not a workspace file or URL. For project workspace reference files (e.g. PNG/PDF/MD/scripts), pass workspace_sources instead; changing the Wiki target path cannot fix this field.`,
				),
				{ code: "source-note-required", field: `source_paths[${index}]`, retryable: false },
			);
		}
	}
}

export function validateWikiSourcePaths(paths: unknown): asserts paths is string[] {
	checkSources(paths, (entries, index) => {
		const path = entries[index];
		return (
			typeof path === "string" &&
			!path.includes("\\") &&
			!path.startsWith("/") &&
			path.endsWith(".md") &&
			!path.split("/").some((segment) => !segment || segment.startsWith("."))
		);
	});
}

const PROTECTED_NAV_NAMES_RE = /^_?(?:index|home|moc|context|readme)\.md$/i;
const UNSAFE_TARGET_CHARS_RE = /[[\]#|:]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}]/u;
const ALLOWED_CATEGORIZED_PREFIXES = [
	"Library/Papers/",
	"Library/Methods/",
	"Library/Tools/",
	"Library/Datasets/",
	"Library/Concepts/",
] as const;

function isSafeTargetSegment(segment: string): boolean {
	return (
		Boolean(segment) &&
		segment === segment.trim() &&
		segment !== "." &&
		segment !== ".." &&
		!segment.includes("/") &&
		!segment.includes("\\") &&
		allowedSegment(segment) &&
		!UNSAFE_TARGET_CHARS_RE.test(segment)
	);
}

function invalidWikiTargetError(project: string, nestedSubdir = false): Error {
	const example = `Inbox/<slug>.md, Projects/${project}/Inbox/<slug>.md, Wiki/<slug>.md, or Projects/${project}/Wiki/<slug>.md (for example Inbox/pilot-notes.md or Wiki/nature-volcano.md)`;
	const message = nestedSubdir
		? `Target must be a flat shared or current-project Wiki/Inbox page, not navigation or a nested subdirectory. Use ${example}.`
		: `Target must be a shared or current-project Wiki/Inbox page, not navigation. Use ${example}.`;
	return Object.assign(new Error(message), {
		code: "invalid-wiki-target",
		field: "path",
		retryable: false,
	});
}

function matchTargetTail(path: string, project: string): string | null {
	const projectPrefixes = isSafeTargetSegment(project)
		? [`Projects/${project}/Wiki/`, `Projects/${project}/Inbox/`]
		: [];
	const allowedPrefixes = ["Wiki/", "Inbox/", ...projectPrefixes, ...ALLOWED_CATEGORIZED_PREFIXES];
	for (const prefix of allowedPrefixes) {
		if (path.startsWith(prefix)) return path.slice(prefix.length);
	}
	return null;
}

export function targetWikiPath(path: unknown, project: string): string {
	if (typeof path !== "string") throw invalidWikiTargetError(project);
	const parts = path.split("/");
	if (
		!path.endsWith(".md") ||
		path.startsWith("/") ||
		path.includes("\\") ||
		parts.some((part) => !isSafeTargetSegment(part))
	)
		throw invalidWikiTargetError(project);
	const tail = matchTargetTail(path, project);
	if (!tail) throw invalidWikiTargetError(project);
	if (tail.includes("/")) throw invalidWikiTargetError(project, true);
	const stem = tail.slice(0, -3);
	if (!stem || stem.trim() !== stem || stem.endsWith(".") || PROTECTED_NAV_NAMES_RE.test(tail))
		throw invalidWikiTargetError(project);
	return path;
}

export function immutableWikiProposalHash(proposal: WikiProposalShape): string {
	return wikiContentHash(
		JSON.stringify({
			id: proposal.id,
			vaultId: proposal.vaultId,
			bindingRevision: proposal.bindingRevision,
			project: proposal.project,
			path: proposal.path,
			title: proposal.title,
			rationale: proposal.rationale,
			createdAt: proposal.createdAt,
			before: proposal.before,
			after: proposal.after,
			sources: proposal.sources,
		}),
	);
}

export const wikiContentHash = (text: string | Buffer): string =>
	createHash("sha256").update(text).digest("hex");

export function managedParts(text: string): ManagedParts {
	const start = text.indexOf(MANAGED_START);
	const end = text.indexOf(MANAGED_END);
	if (
		start < 0 !== end < 0 ||
		end < start ||
		(start >= 0 && (text.includes(MANAGED_START, start + 1) || text.includes(MANAGED_END, end + 1)))
	)
		throw new Error("Invalid managed block markers");
	return { start, end, body: start < 0 ? "" : text.slice(start + MANAGED_START.length, end).trim() };
}

/**
 * Agent drafts often arrive as a whole page: wrapped in a ```markdown fence, with their own frontmatter and
 * `# Title`. The page already has both outside the managed block, so inserting them verbatim duplicates the
 * header (seen in vaults written before 2026-10). Strip a wrapping fence, a leading frontmatter block and a
 * leading H1 that repeats the page title (or any leading H1 when no title is known).
 */
export function stripManagedHeader(body: string, pageTitle?: string): string {
	let text = stripBom(String(body)).trim();
	const fenced = text.match(/^```(?:markdown|md)?[ \t]*\n([\s\S]*?)\n```\s*$/iu);
	if (fenced?.[1] !== undefined) text = fenced[1].trim();
	text = text.replace(/^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/u, "").trim();
	const heading = text.match(/^#[ \t]+([^\n]+)(?:\n+|$)/u);
	if (heading?.[1] !== undefined) {
		const found = heading[1].trim();
		const expected = pageTitle?.trim();
		if (!expected || found === expected || expected.startsWith(found) || found.startsWith(expected))
			text = text.slice(heading[0].length).trim();
	}
	return text;
}

export function proposedWikiText(original: string | null, title: string, body: string): string {
	return withManagedWikiBlock(original, title, stripManagedHeader(body, title));
}

export function withManagedWikiBlock(original: string | null, title: string, body: string): string {
	const block = `${MANAGED_START}\n${body}\n${MANAGED_END}`;
	if (original === null)
		return `---\ntype: wiki\nstatus: unverified\n---\n\n# ${title}\n\n${block}\n\n## Human review\n\n`;
	const { start, end } = managedParts(original);
	return start < 0
		? `${original}${original.endsWith("\n") ? "\n" : "\n\n"}${block}\n`
		: original.slice(0, start) + block + original.slice(end + MANAGED_END.length);
}
