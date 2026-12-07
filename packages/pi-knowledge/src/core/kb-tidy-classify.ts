import { isMap, isScalar, parseDocument } from "yaml";
import type { NoteClass, NoteStatus, NoteType } from "./ingest-frontmatter.js";
import { frontmatterBlock, yamlScalar } from "./kb-tidy-frontmatter.js";
import { isExcalidrawNote } from "./kb-tidy-note.js";
import { frontmatterEnd, lineEnding } from "./kb-tidy-text.js";

export type ModeBNoteType = NoteType | "journal" | "inbox";

export interface ModeBClassification {
	type: ModeBNoteType;
	noteClass: NoteClass;
	project: string;
	status: NoteStatus;
	targetDir: string;
	summary: string;
	source: "rule" | "fallback-inbox";
	isExcalidraw: boolean;
}

export interface AiClassifyCandidate {
	path: string;
	title: string;
	excerpt300: string;
}

export interface AiClassifySuggestion {
	path: string;
	targetDir: string;
	type: ModeBNoteType;
	project?: string;
	summary?: string;
}

function buildAliasMap<T extends string>(
	groups: ReadonlyArray<readonly [T, readonly string[]]>,
): Record<string, T> {
	const out: Record<string, T> = {};
	for (const [target, aliases] of groups) {
		out[target] = target;
		for (const alias of aliases) out[alias] = target;
	}
	return out;
}

const LEGACY_TYPE_MAP = buildAliasMap<ModeBNoteType>([
	["paper", ["literature", "source", "reference", "article"]],
	["method", ["protocol", "pipeline-step", "workflow", "assay"]],
	["software", ["tool", "script", "module", "package"]],
	["dataset", ["data", "corpus"]],
	["wiki", ["overview", "moc"]],
	["concept", []],
	["entity", []],
	["idea", ["hypothesis"]],
	["claim", []],
	["evidence", []],
	["decision", []],
	["question", []],
	["artifact", ["result", "output"]],
	["explainer", []],
	["run", ["run-result"]],
	["journal", ["daily", "weekly"]],
	["inbox", []],
]);

const LEGACY_STATUS_MAP = buildAliasMap<NoteStatus>([
	["candidate", ["draft", "pending", "generated", "proposed", "active", "wip", "in-progress"]],
	["verified", ["applied", "confirmed", "reviewed", "succeeded", "done", "completed", "published", "final"]],
	["stale", ["outdated"]],
	["superseded", ["deprecated", "retracted"]],
	["archived", ["closed"]],
]);

function readFrontmatterFields(text: string): Record<string, string> {
	const block = frontmatterBlock(text);
	if (!block || block === "unclosed") return {};
	const doc = parseDocument(block.raw);
	if (doc.errors.length > 0 || !isMap(doc.contents)) return {};
	const out: Record<string, string> = {};
	for (const pair of doc.contents.items) {
		if (!isScalar(pair.key) || typeof pair.key.value !== "string") continue;
		if (isScalar(pair.value) && pair.value.value !== null && pair.value.value !== undefined) {
			out[pair.key.value.toLowerCase()] = String(pair.value.value).trim();
		}
	}
	return out;
}

/** Extracts a concise one-line summary (≤60 chars) from frontmatter or the note body. */
export function extractNoteSummary(text: string, fallbackTitle: string): string {
	const fields = readFrontmatterFields(text);
	const existing = fields.summary || fields.description || "";
	if (existing) return truncateSummary(existing);

	const body = text.slice(frontmatterEnd(text));
	let inFence = false;
	for (const rawLine of body.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (/^(?:`{3,}|~{3,})/u.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence || !line) continue;
		if (/^(?:#{1,6}\s|<!--|---|===|\||>\s*\[!)/u.test(line)) continue;
		const cleaned = cleanInlineMarkdown(line);
		if (cleaned.length >= 4) return truncateSummary(cleaned);
	}
	return truncateSummary(fallbackTitle);
}

function cleanInlineMarkdown(line: string): string {
	return line
		.replaceAll(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/gu, "$2")
		.replaceAll(/!?\[\[([^\]]+)\]\]/gu, "$1")
		.replaceAll(/!?\[([^\]]*)\]\([^)]+\)/gu, "$1")
		.replaceAll(/[*_`~>]/gu, "")
		.replaceAll(/\s+/gu, " ")
		.trim();
}

function truncateSummary(text: string): string {
	const compact = text.replaceAll(/\s+/gu, " ").trim();
	return compact.length <= 60 ? compact : `${compact.slice(0, 57)}...`;
}

/** Extracts title + first 300 body characters for optional AI batch classification. */
export function buildAiClassifyCandidate(relPath: string, text: string): AiClassifyCandidate {
	const fields = readFrontmatterFields(text);
	const filename = (relPath.split("/").at(-1) ?? relPath).replace(/\.md$/iu, "");
	const body = text.slice(frontmatterEnd(text)).trim();
	const headingMatch = /^#[ \t]+(.+)$/mu.exec(body);
	const title = fields.title || headingMatch?.[1]?.trim() || filename;
	const excerpt300 = body.replaceAll(/\s+/gu, " ").slice(0, 300);
	return { path: relPath, title, excerpt300 };
}

function mapStatus(raw: string | undefined): NoteStatus {
	if (!raw) return "candidate";
	return LEGACY_STATUS_MAP[raw.toLowerCase()] ?? "candidate";
}

function targetDirForType(type: ModeBNoteType, project: string): string {
	if (type === "wiki" || type === "concept" || type === "entity") return "Wiki";
	if (type === "paper") return "Library/Papers";
	if (type === "method") return "Library/Methods";
	if (type === "software") return "Library/Tools";
	if (type === "dataset") return "Library/Datasets";
	if (type === "journal") return "Journal";
	if (type === "run") return project !== "shared" ? `Projects/${project}/Runs` : "Inbox";
	if (project !== "shared") return `Projects/${project}`;
	if (type === "inbox") return "Inbox";
	return "Inbox";
}

function classifyProjectDirectory(
	parts: readonly string[],
	projectSlugMap: ReadonlyMap<string, string>,
): { type: ModeBNoteType; project: string; targetDir: string; source: "rule" } {
	const rawProj = parts[1] ?? "";
	const slug = projectSlugMap.get(rawProj) ?? "misc";
	const subLower = (parts[2] ?? "").toLowerCase();
	const type: ModeBNoteType =
		subLower === "runs" ? "run" : /script|tool/u.test(subLower) ? "software" : "artifact";
	return {
		type,
		project: slug,
		targetDir: type === "run" ? `Projects/${slug}/Runs` : `Projects/${slug}`,
		source: "rule",
	};
}

function classifyResourceDirectory(joinedLower: string): {
	type: ModeBNoteType;
	project: string;
	targetDir: string;
	source: "rule";
} {
	if (/tool|software|script|module/u.test(joinedLower))
		return { type: "software", project: "shared", targetDir: "Library/Tools", source: "rule" };
	if (/dataset|data/u.test(joinedLower))
		return { type: "dataset", project: "shared", targetDir: "Library/Datasets", source: "rule" };
	if (/method|protocol/u.test(joinedLower))
		return { type: "method", project: "shared", targetDir: "Library/Methods", source: "rule" };
	return { type: "paper", project: "shared", targetDir: "Library/Papers", source: "rule" };
}

function classifyByDirectory(
	relPath: string,
	projectSlugMap: ReadonlyMap<string, string>,
): { type: ModeBNoteType; project: string; targetDir: string; source: "rule" | "fallback-inbox" } {
	const parts = relPath.split("/");
	const topLower = (parts[0] ?? "").toLowerCase();
	const joinedLower = relPath.toLowerCase();

	if (parts.length === 1 && topLower === "home.md")
		return { type: "wiki", project: "shared", targetDir: "", source: "rule" };
	if (topLower === "10-projects" || topLower === "projects")
		return classifyProjectDirectory(parts, projectSlugMap);
	if (topLower === "40-journal" || topLower === "journal")
		return { type: "journal", project: "shared", targetDir: "Journal", source: "rule" };
	if (topLower === "wiki" || topLower === "concepts" || topLower === "entities")
		return { type: "wiki", project: "shared", targetDir: "Wiki", source: "rule" };
	if (topLower === "references" || /30-resources\/literature|library\/papers/u.test(joinedLower))
		return { type: "paper", project: "shared", targetDir: "Library/Papers", source: "rule" };
	if (topLower === "20-areas" || /library\/methods|lab protocols?|protocols?/u.test(joinedLower)) {
		const isMethod = /protocol|method|pipeline|workflow|实验|流程|方法/u.test(joinedLower);
		return isMethod
			? { type: "method", project: "shared", targetDir: "Library/Methods", source: "rule" }
			: { type: "wiki", project: "shared", targetDir: "Wiki", source: "rule" };
	}
	if (topLower === "30-resources" || topLower === "library") return classifyResourceDirectory(joinedLower);
	if (topLower === "50-writing")
		return { type: "artifact", project: "writing", targetDir: "Projects/writing", source: "rule" };
	if (topLower === "indexes")
		return { type: "wiki", project: "shared", targetDir: "Indexes", source: "rule" };
	if (topLower === "inbox") return { type: "inbox", project: "shared", targetDir: "Inbox", source: "rule" };
	return { type: "inbox", project: "shared", targetDir: "Inbox", source: "fallback-inbox" };
}

/** Step-1 deterministic rule-based classifier for Mode B migration. */
export function classifyNoteForModeB(
	relPath: string,
	text: string,
	projectSlugMap: ReadonlyMap<string, string>,
): ModeBClassification {
	const fields = readFrontmatterFields(text);
	const isExcalidraw = isExcalidrawNote(text);
	const dirGuess = classifyByDirectory(relPath, projectSlugMap);
	const mappedType = fields.type ? LEGACY_TYPE_MAP[fields.type.toLowerCase()] : undefined;

	const type = mappedType ?? dirGuess.type;
	const project = dirGuess.project;
	const targetDir =
		dirGuess.targetDir === "" || dirGuess.project !== "shared"
			? dirGuess.targetDir
			: mappedType
				? targetDirForType(mappedType, project)
				: dirGuess.targetDir;
	const noteClass: NoteClass =
		type === "run" || type === "artifact" || type === "explainer" ? "run-result" : "knowledge";
	const status = mapStatus(fields.status);
	const filename = (relPath.split("/").at(-1) ?? relPath).replace(/\.md$/iu, "");
	const summary = extractNoteSummary(text, filename);

	return {
		type,
		noteClass,
		project,
		status,
		targetDir,
		summary,
		source: mappedType || dirGuess.source === "rule" ? "rule" : "fallback-inbox",
		isExcalidraw,
	};
}

export interface GentleFrontmatterPatch {
	type: ModeBNoteType;
	noteClass: NoteClass;
	project: string;
	status: NoteStatus;
	summary?: string;
}

/**
 * Gently enriches YAML frontmatter using `yaml` AST parsing.
 * Preserves all existing custom keys and YAML comments verbatim; only appends missing
 * `type`, `class`, `project`, `status`, and optional `summary` fields.
 */
export function enrichFrontmatterGentle(text: string, patch: GentleFrontmatterPatch): string {
	const eol = lineEnding(text);
	const block = frontmatterBlock(text);
	if (block === "unclosed") return text;

	const additions: Array<[string, string]> = [
		["type", patch.type],
		["class", patch.noteClass],
		["project", patch.project],
		["status", patch.status],
		...(patch.summary ? ([["summary", patch.summary]] as Array<[string, string]>) : []),
	];

	if (block === null) {
		const lines = additions.map(([k, v]) => `${k}: ${yamlScalar(v, k === "summary")}`);
		return `---${eol}${lines.join(eol)}${eol}---${eol}${eol}${text}`;
	}

	const doc = parseDocument(block.raw);
	if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents))) return text;

	const existingKeys = new Set<string>();
	if (isMap(doc.contents)) {
		for (const pair of doc.contents.items) {
			if (isScalar(pair.key) && typeof pair.key.value === "string") {
				existingKeys.add(pair.key.value.toLowerCase());
			}
		}
	}

	const missingLines = additions
		.filter(([key]) => !existingKeys.has(key))
		.map(([key, value]) => `${key}: ${yamlScalar(value, key === "summary")}`);
	if (missingLines.length === 0) return text;

	const prefix = block.raw.length > 0 && !block.raw.endsWith("\n") ? `${block.raw}${eol}` : block.raw;
	const nextRaw = `${prefix}${missingLines.join(eol)}${eol}`;
	if (parseDocument(nextRaw).errors.length > 0) return text;
	return text.slice(0, block.start) + nextRaw + text.slice(block.end);
}
