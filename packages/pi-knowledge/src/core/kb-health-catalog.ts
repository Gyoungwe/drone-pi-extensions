/**
 * The read-only Vault health report (`knowledge-health/1`).
 *
 * The report is the input of the later tidy plan, review page and batch apply,
 * so every finding names one reason from this catalog; the reason fixes the
 * category, the consequence sentence and whether the first tidy release may
 * change it on its own.
 */

export const HEALTH_SCHEMA = "knowledge-health/1";

export const HEALTH_CATEGORIES = [
	"not-indexed",
	"invisible",
	"broken-link",
	"duplicate-name",
	"untitled",
	"frontmatter",
	"suspected-duplicate",
	"encoding",
	"logseq",
	"notion",
] as const;
export type HealthCategory = (typeof HEALTH_CATEGORIES)[number];

/** `yes`: the first tidy release may fix it; `bulk-move`: it waits for the host's batch move grant. */
export type HealthAutoFix = "yes" | "no" | "bulk-move";

interface ReasonSpec {
	category: HealthCategory;
	consequence: string;
	autoFix: HealthAutoFix;
}

export const HEALTH_REASONS = {
	"reserved-case": {
		category: "not-indexed",
		consequence: "规范目录大小写不对，整棵子树不进索引",
		autoFix: "bulk-move",
	},
	"too-large": { category: "not-indexed", consequence: "超过 1 MiB，这篇不进索引", autoFix: "no" },
	symlink: { category: "not-indexed", consequence: "符号链接不被跟随，目标内容不进索引", autoFix: "no" },
	"non-md-extension": {
		category: "not-indexed",
		consequence: "扩展名不是 .md，这篇不进索引",
		autoFix: "bulk-move",
	},
	unreadable: { category: "not-indexed", consequence: "索引读不出这篇，检索不到", autoFix: "no" },
	"project-folder": {
		category: "invisible",
		consequence: "项目文件夹名不是小写短横线，进了索引但任何项目都读不到",
		autoFix: "bulk-move",
	},
	"unresolved-link": {
		category: "broken-link",
		consequence: "链接目标不存在，图谱和反链断开",
		autoFix: "no",
	},
	"ambiguous-link": {
		category: "broken-link",
		consequence: "只写笔记名的链接对应多篇同名笔记，按歧义处理连不上",
		autoFix: "yes",
	},
	"root-note-link": {
		category: "broken-link",
		consequence: "只写名字的链接指向库根目录笔记，按设计永远连不上",
		autoFix: "yes",
	},
	"relative-markdown-link": {
		category: "broken-link",
		consequence: "Markdown 相对链接不进链接表，图谱、反链和孤立页体检失效",
		autoFix: "yes",
	},
	"relative-wikilink": {
		category: "broken-link",
		consequence: "相对路径的 [[ ]] 链接被静默丢弃",
		autoFix: "yes",
	},
	"missing-embed": {
		category: "broken-link",
		consequence: "![[ ]] 嵌入的附件在库里找不到",
		autoFix: "no",
	},
	"duplicate-name": {
		category: "duplicate-name",
		consequence: "同名笔记让只写名字的链接产生歧义",
		autoFix: "bulk-move",
	},
	untitled: {
		category: "untitled",
		consequence: "标题是文件名或哈希，图谱与体检标为无标题",
		autoFix: "no",
	},
	"frontmatter-syntax": {
		category: "frontmatter",
		consequence: "frontmatter 解析失败，字段全部丢失，只能退回标题行或文件名",
		autoFix: "yes",
	},
	"frontmatter-unclosed": {
		category: "frontmatter",
		consequence: "frontmatter 没有结束的 ---，整块被当成正文",
		autoFix: "yes",
	},
	"frontmatter-restricted": {
		category: "frontmatter",
		consequence: "frontmatter 用了索引不支持的写法，字段被静默丢弃",
		autoFix: "yes",
	},
	"same-identity": {
		category: "suspected-duplicate",
		consequence: "与另一篇有相同的文献标识，疑似重复笔记",
		autoFix: "no",
	},
	"same-content": {
		category: "suspected-duplicate",
		consequence: "与另一篇正文完全相同，疑似重复笔记",
		autoFix: "no",
	},
	"non-utf8": { category: "encoding", consequence: "不是 UTF-8，按 UTF-8 读出来是乱码", autoFix: "yes" },
	bom: { category: "encoding", consequence: "文件开头有 BOM，部分工具会读错首行", autoFix: "yes" },
	crlf: { category: "encoding", consequence: "Windows 换行，自动改写时容易产生重复块", autoFix: "yes" },
	"logseq-backup": {
		category: "logseq",
		consequence: "Logseq 备份目录被当成重复笔记索引",
		autoFix: "bulk-move",
	},
	"logseq-namespace": {
		category: "logseq",
		consequence: "Logseq 命名空间文件名（%2F）与链接名对不上",
		autoFix: "bulk-move",
	},
	"logseq-properties": {
		category: "logseq",
		consequence: "key:: value 属性块不被识别为字段",
		autoFix: "yes",
	},
	"notion-id-name": {
		category: "notion",
		consequence: "文件名带 Notion 32 位 ID，裸名链接对不上",
		autoFix: "bulk-move",
	},
	"notion-escaped-link": {
		category: "notion",
		consequence: "链接里带 %20 等转义，不进链接表",
		autoFix: "yes",
	},
} as const satisfies Record<string, ReasonSpec>;
export type HealthReason = keyof typeof HEALTH_REASONS;

/** One problem at one Vault-relative path (a directory for whole-subtree reasons). */
export interface HealthFinding {
	path: string;
	category: HealthCategory;
	reason: HealthReason;
	consequence: string;
	autoFix: HealthAutoFix;
	/** The link target, decoder name or parser message behind the finding. */
	detail?: string;
	/** 1-based line in the file, when the finding has one. */
	line?: number;
	/** The other paths of a duplicate group. */
	related?: string[];
}

export interface HealthReport {
	schema: typeof HEALTH_SCHEMA;
	revision: number;
	scanned: { files: number; notes: number };
	/** Whole-Vault counts, including findings outside the caller's project scope. */
	total: number;
	counts: Record<HealthCategory, number>;
	reasons: Partial<Record<HealthReason, number>>;
	/** Findings the caller may list; project notes of other projects are counted but not listed. */
	listed: number;
	offset: number;
	limit: number;
	items: HealthFinding[];
}

export function finding(
	path: string,
	reason: HealthReason,
	extra: Pick<HealthFinding, "detail" | "line" | "related"> = {},
): HealthFinding {
	const spec = HEALTH_REASONS[reason];
	return {
		path,
		category: spec.category,
		reason,
		consequence: spec.consequence,
		autoFix: spec.autoFix,
		...extra,
	};
}
