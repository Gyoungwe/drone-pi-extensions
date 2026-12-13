/**
 * Tool metadata shared by both entries (docs/PI-EXTENSION-CONVENTIONS.md §4).
 * Every tool is `deferred` under its capability domain (T768 §4.6): literature, local sources,
 * connectors and runs live under `domain.literature-web`; Zotero tools live under
 * `domain.knowledge-base`. Plain Pi needs `+tool_search` (or `drone-harness`) to activate them.
 */

/** `details` contract version of every tool result (README "Tool results"). */
export const RESEARCH_DETAILS_VERSION = 1;

const literatureNamespace = Object.freeze({
	name: "domain.literature-web",
	description:
		"Literature and web search: search local sources, literature databases and the web, fetch public pages, list connectors and track research runs (文献检索/引文核验/全文抓取).",
	aliases: Object.freeze(["doi", "pubmed", "crossref", "pdf", "web"]),
});

const knowledgeNamespace = Object.freeze({
	name: "domain.knowledge-base",
	description:
		"Knowledge base and Vault: inspect, save and update papers in Zotero and notes in Obsidian (知识库/笔记/Obsidian/维基/Zotero文献库).",
	aliases: Object.freeze(["obsidian", "vault", "wiki", "zotero"]),
});

type Hints = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean };
export type ToolMeta = {
	readonly annotations: Readonly<Hints>;
	readonly namespace: Readonly<{ name: string; description: string; aliases?: readonly string[] }>;
	readonly exposure: "direct" | "deferred";
};

const meta = (
	annotations: Hints,
	namespace: Readonly<{ name: string; description: string; aliases?: readonly string[] }>,
): ToolMeta =>
	Object.freeze({ annotations: Object.freeze(annotations), namespace, exposure: "deferred" as const });

/** Reads the workspace or the session only. */
export const READ_ONLY = meta(
	{ readOnlyHint: true, destructiveHint: false, openWorldHint: false },
	literatureNamespace,
);
/** Reads only, but reaches a service outside this machine's workspace (Zotero). */
export const READ_ONLY_REMOTE = meta(
	{ readOnlyHint: true, destructiveHint: false, openWorldHint: true },
	knowledgeNamespace,
);
/** Reads the public web only; found through `tool_search`. */
export const WEB_READ: ToolMeta = meta(
	{ readOnlyHint: true, destructiveHint: false, openWorldHint: true },
	literatureNamespace,
);
/** Creates files in the workspace; never deletes or overwrites user content. */
export const WRITES_WORKSPACE = meta(
	{ readOnlyHint: false, destructiveHint: false, openWorldHint: false },
	literatureNamespace,
);
/** Creates one item in the user's Zotero library. */
export const WRITES_REMOTE = meta(
	{ readOnlyHint: false, destructiveHint: false, openWorldHint: true },
	knowledgeNamespace,
);
/** Changes an existing item in the user's Zotero library. */
export const CHANGES_REMOTE = meta(
	{ readOnlyHint: false, destructiveHint: true, openWorldHint: true },
	knowledgeNamespace,
);

/** A tool result whose text is the JSON of its versioned `details`. */
export function versionedResult<T extends object>(details: T, visible?: object) {
	const versioned = { v: RESEARCH_DETAILS_VERSION, ...details };
	const shown = visible ? { v: RESEARCH_DETAILS_VERSION, ...visible } : versioned;
	return { content: [{ type: "text" as const, text: JSON.stringify(shown, null, 2) }], details: versioned };
}
