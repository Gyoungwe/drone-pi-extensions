import {
	type BuiltinKnowledgeCategory,
	isValidDynamicCategorySlug,
	KNOWLEDGE_CATEGORIES,
	matchRegistryFolder,
	normalizeCategoryToken,
	resolveRegistryCategory,
	type VaultCategoryRegistry,
} from "./category-registry.js";
import { parseFrontmatter } from "./ingest-frontmatter.js";

export { KNOWLEDGE_CATEGORIES };
export type KnowledgeCategory = BuiltinKnowledgeCategory;
export type NoteCategory = string;

export interface KnowledgeCategoryDescriptor {
	id: BuiltinKnowledgeCategory;
	labelZh: string;
	labelEn: string;
	targetDir: string;
	noteTypes: readonly string[];
}

export const KNOWLEDGE_CATEGORY_DESCRIPTORS: readonly KnowledgeCategoryDescriptor[] = [
	{
		id: "wiki",
		labelZh: "综述与概念",
		labelEn: "Wiki & Concepts",
		targetDir: "Wiki",
		noteTypes: ["wiki", "concept", "entity"],
	},
	{ id: "paper", labelZh: "文献", labelEn: "Papers", targetDir: "Library/Papers", noteTypes: ["paper"] },
	{
		id: "method",
		labelZh: "方法与流程",
		labelEn: "Methods",
		targetDir: "Library/Methods",
		noteTypes: ["method"],
	},
	{
		id: "software",
		labelZh: "工具与脚本",
		labelEn: "Tools & Software",
		targetDir: "Library/Tools",
		noteTypes: ["software"],
	},
	{
		id: "dataset",
		labelZh: "数据集",
		labelEn: "Datasets",
		targetDir: "Library/Datasets",
		noteTypes: ["dataset"],
	},
	{ id: "idea", labelZh: "想法与假设", labelEn: "Ideas", targetDir: "Projects", noteTypes: ["idea"] },
	{
		id: "project",
		labelZh: "课题研究",
		labelEn: "Projects",
		targetDir: "Projects",
		noteTypes: ["claim", "evidence", "decision", "question", "artifact", "explainer"],
	},
	{ id: "run", labelZh: "计算批次", labelEn: "Compute Runs", targetDir: "Projects", noteTypes: ["run"] },
	{ id: "journal", labelZh: "日记与周报", labelEn: "Journal", targetDir: "Journal", noteTypes: ["journal"] },
	{ id: "inbox", labelZh: "待整理", labelEn: "Inbox", targetDir: "Inbox", noteTypes: ["inbox"] },
] as const;

export interface ClassifiedNoteCategory {
	id: string;
	discovered: boolean;
	rawLabel?: string;
}

const SKIP_SEMANTIC_DIRS = new Set([
	"projects",
	"library",
	"attachments",
	"templates",
	"indexes",
	"_template",
	"explainers",
]);

/** Maps a frontmatter `type` (including legacy aliases) to its unified category. */
export function categoryForType(rawType: string): BuiltinKnowledgeCategory | "other" {
	const value = rawType.trim().toLowerCase();
	if (!value) return "other";
	if (/^(?:wiki|concept|entity|overview|moc|综述|概念|实体)$/.test(value)) return "wiki";
	if (/^(?:paper|literature|source|reference|article|文献|论文)$/.test(value)) return "paper";
	if (/^(?:method|protocol|pipeline-step|workflow|assay|方法|流程)$/.test(value)) return "method";
	if (/^(?:software|tool|script|module|cli|package|软件|工具|脚本)$/.test(value)) return "software";
	if (/^(?:dataset|data|corpus|benchmark|数据集)$/.test(value)) return "dataset";
	if (/^(?:idea|hypothesis|想法|假设)$/.test(value)) return "idea";
	if (/^(?:run|run-result|batch|计算批次)$/.test(value)) return "run";
	if (/^(?:claim|evidence|decision|question|artifact|explainer|result|project|课题|结论|证据)$/.test(value))
		return "project";
	if (/^(?:journal|daily|weekly|log|diary|日记|周报)$/.test(value)) return "journal";
	if (/^(?:inbox|draft|scratch|待整理)$/.test(value)) return "inbox";
	return keywordCategory(value);
}

function keywordCategory(value: string): BuiltinKnowledgeCategory | "other" {
	if (/paper|literature|reference|文献|论文/.test(value)) return "paper";
	if (/software|tool|script|module|软件|工具/.test(value)) return "software";
	if (/method|protocol|pipeline|workflow|方法|流程/.test(value)) return "method";
	if (/dataset|数据集/.test(value)) return "dataset";
	if (/wiki|concept|entity|概念|综述/.test(value)) return "wiki";
	if (/idea|hypothes|想法|假设/.test(value)) return "idea";
	if (/\bruns?\b|计算批次/.test(value)) return "run";
	if (/journal|daily|weekly|日记|周报/.test(value)) return "journal";
	if (/inbox|待整理/.test(value)) return "inbox";
	return "other";
}

function folderCategory(directory: string): BuiltinKnowledgeCategory | null {
	if (/^(?:wiki|concepts?|entities|domains?|综述|概念)$/.test(directory)) return "wiki";
	if (/^(?:papers?|literature|references?|文献|论文)$/.test(directory)) return "paper";
	if (/^(?:methods?|protocols?|pipelines?|lab protocols?|方法|流程)$/.test(directory)) return "method";
	if (/^(?:software|tools?|scripts?|modules?|软件|工具)$/.test(directory)) return "software";
	if (/^(?:datasets?|data|数据集)$/.test(directory)) return "dataset";
	if (/^(?:ideas?|hypotheses|想法|假设)$/.test(directory)) return "idea";
	if (/^(?:runs?|计算批次)$/.test(directory)) return "run";
	if (/^(?:journal|daily|weekly|40-journal|日记|周报)$/.test(directory)) return "journal";
	if (/^(?:inbox|待整理)$/.test(directory)) return "inbox";
	if (/^(?:projects?|10-projects|课题)$/.test(directory)) return "project";
	return null;
}

function resolveCandidate(
	raw: string,
	registry: VaultCategoryRegistry | undefined,
): ClassifiedNoteCategory | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const resolved = resolveRegistryCategory(trimmed, registry);
	if (resolved) return { id: resolved, discovered: false };
	const builtin = categoryForType(trimmed);
	if (builtin !== "other") return { id: builtin, discovered: false };
	const slug = normalizeCategoryToken(trimmed);
	if (isValidDynamicCategorySlug(slug)) return { id: slug, discovered: true, rawLabel: trimmed };
	return null;
}

function semanticDirectorySegment(rawSegments: readonly string[]): string | null {
	const first = rawSegments[0];
	if (!first) return null;
	const firstLower = first.toLowerCase();
	if (firstLower === "library") return rawSegments.length >= 2 ? (rawSegments[1] ?? null) : null;
	if (SKIP_SEMANTIC_DIRS.has(firstLower)) return null;
	return first;
}

const classifications = { count: 0 };

/** How many notes have been classified since the process started. */
export function noteCategoryCount(): number {
	return classifications.count;
}

/** Classifies a note with priority: frontmatter.category > frontmatter.type > semantic directory > filename. */
export function classifyNoteCategory(
	row: { path: string; body: string },
	registry?: VaultCategoryRegistry,
): ClassifiedNoteCategory {
	classifications.count++;
	const data = parseFrontmatter(row.body).data;
	const explicitCategory = String(data?.category || "").trim();
	if (explicitCategory) {
		const matched = resolveCandidate(explicitCategory, registry);
		if (matched) return matched;
	}
	const explicitType = String(data?.type || "").trim();
	if (explicitType) {
		const matched = resolveCandidate(explicitType, registry);
		if (matched) return matched;
	}
	const noteClass = String(data?.class || "")
		.trim()
		.toLowerCase();
	if (noteClass === "run-result") return { id: "run", discovered: false };

	const folderMatch = matchRegistryFolder(row.path, registry);
	if (folderMatch) return { id: folderMatch, discovered: false };

	const rawSegments = row.path.split("/");
	const filename = (rawSegments.pop() ?? "").toLowerCase();
	const semanticSeg = semanticDirectorySegment(rawSegments);
	if (semanticSeg) {
		const resolved = resolveRegistryCategory(semanticSeg, registry);
		if (resolved) return { id: resolved, discovered: false };
		const builtinDir = folderCategory(semanticSeg.toLowerCase());
		if (builtinDir) return { id: builtinDir, discovered: false };
		const slug = normalizeCategoryToken(semanticSeg);
		if (isValidDynamicCategorySlug(slug)) return { id: slug, discovered: true, rawLabel: semanticSeg.trim() };
	}
	for (const directory of [...rawSegments].reverse()) {
		const matched = folderCategory(directory.toLowerCase());
		if (matched) return { id: matched, discovered: false };
	}
	return { id: keywordCategory(filename), discovered: false };
}

/** Explicit metadata wins; an untyped note uses its category folder before its filename. */
export function noteCategory(
	row: { path: string; body: string },
	registry?: VaultCategoryRegistry,
): NoteCategory {
	return classifyNoteCategory(row, registry).id;
}
