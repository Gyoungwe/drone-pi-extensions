import { parseFrontmatter } from "./ingest-frontmatter.js";

/**
 * Unified knowledge categories aligned with `drone-note/1` (`ingest-frontmatter.ts`).
 * Single source of truth shared by backend counts, recent-by-category views, Mode B migration,
 * and host sidebar UI (`WikiCategorySidebar`).
 */
export const KNOWLEDGE_CATEGORIES = [
	"wiki",
	"paper",
	"method",
	"software",
	"dataset",
	"idea",
	"project",
	"run",
	"journal",
	"inbox",
] as const;

export type KnowledgeCategory = (typeof KNOWLEDGE_CATEGORIES)[number];
export type NoteCategory = KnowledgeCategory | "other";

export interface KnowledgeCategoryDescriptor {
	id: KnowledgeCategory;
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
	{
		id: "paper",
		labelZh: "文献",
		labelEn: "Papers",
		targetDir: "Library/Papers",
		noteTypes: ["paper"],
	},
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
	{
		id: "idea",
		labelZh: "想法与假设",
		labelEn: "Ideas",
		targetDir: "Projects",
		noteTypes: ["idea"],
	},
	{
		id: "project",
		labelZh: "课题研究",
		labelEn: "Projects",
		targetDir: "Projects",
		noteTypes: ["claim", "evidence", "decision", "question", "artifact", "explainer"],
	},
	{
		id: "run",
		labelZh: "计算批次",
		labelEn: "Compute Runs",
		targetDir: "Projects",
		noteTypes: ["run"],
	},
	{
		id: "journal",
		labelZh: "日记与周报",
		labelEn: "Journal",
		targetDir: "Journal",
		noteTypes: ["journal"],
	},
	{
		id: "inbox",
		labelZh: "待整理",
		labelEn: "Inbox",
		targetDir: "Inbox",
		noteTypes: ["inbox"],
	},
] as const;

/** Maps a frontmatter `type` (including legacy aliases) to its unified category. */
export function categoryForType(rawType: string): NoteCategory {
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

function keywordCategory(value: string): NoteCategory {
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

function folderCategory(directory: string): NoteCategory | null {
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

/**
 * How many notes have been classified.
 *
 * Classifying a note means parsing its frontmatter, so it is the work the
 * category cache exists to avoid.  The count lives *inside* the classifier
 * rather than beside it: a counter next to the caller only measures that
 * caller, so a second view that classified the notes on its own would not
 * move it, and a guard on it would pass without guarding anything.
 *
 * Counting classifications rather than timing them keeps the number
 * independent of the machine's speed and load, so a guard on it cannot flake
 * on a busy CI runner.
 *
 * The count lives in an object's property rather than in a module-level
 * `let`: the binding never changes, only the value it holds.
 */
const classifications = { count: 0 };

/** How many notes have been classified since the process started. */
export function noteCategoryCount(): number {
	return classifications.count;
}

/** Explicit metadata wins; an untyped note uses its category folder before its filename. */
export function noteCategory(row: { path: string; body: string }): NoteCategory {
	classifications.count++;
	const data = parseFrontmatter(row.body).data;
	const type = String(data?.type || "").trim();
	if (type) return categoryForType(type);
	const noteClass = String(data?.class || "")
		.trim()
		.toLowerCase();
	if (noteClass === "run-result") return "run";
	const segments = row.path.toLowerCase().split("/");
	const filename = segments.pop() ?? "";
	for (const directory of segments.reverse()) {
		const matched = folderCategory(directory);
		if (matched) return matched;
	}
	return keywordCategory(filename);
}
