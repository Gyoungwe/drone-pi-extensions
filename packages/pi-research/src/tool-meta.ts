/**
 * Tool metadata shared by both entries (docs/PI-EXTENSION-CONVENTIONS.md §4). The research tools
 * are `direct`. The two web tools are `deferred` under the "literature and web search" domain
 * (Drone capability layer, T768 §4.6): `tool_search` finds them, so plain Pi needs `+tool_search`.
 */

/** `details` contract version of every tool result (README "Tool results"). */
export const RESEARCH_DETAILS_VERSION = 1;

const namespace = Object.freeze({
	name: "pi-research",
	description:
		"Evidence-gated research: search and read local sources, track research runs, list connectors and save papers to Zotero.",
});

const webNamespace = Object.freeze({
	name: "domain.literature-web",
	description:
		"Literature and web search: search literature databases, search the web through the configured search model and fetch public pages.",
});

type Hints = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean };
export type ToolMeta = {
	readonly annotations: Readonly<Hints>;
	readonly namespace: Readonly<{ name: string; description: string }>;
	readonly exposure: "direct" | "deferred";
};

const meta = (annotations: Hints): ToolMeta =>
	Object.freeze({ annotations: Object.freeze(annotations), namespace, exposure: "direct" as const });

/** Reads the workspace or the session only. */
export const READ_ONLY = meta({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
/** Reads only, but reaches a service outside this machine's workspace (Zotero). */
export const READ_ONLY_REMOTE = meta({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
/** Reads the public web only; found through `tool_search`. */
export const WEB_READ: ToolMeta = Object.freeze({
	annotations: Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true }),
	namespace: webNamespace,
	exposure: "deferred" as const,
});
/** Creates files in the workspace; never deletes or overwrites user content. */
export const WRITES_WORKSPACE = meta({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
/** Creates one item in the user's Zotero library. */
export const WRITES_REMOTE = meta({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
/** Changes an existing item in the user's Zotero library. */
export const CHANGES_REMOTE = meta({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });

/** A tool result whose text is the JSON of its versioned `details`. */
export function versionedResult(details: object, visible?: object) {
	const versioned = { v: RESEARCH_DETAILS_VERSION, ...details };
	const shown = visible ? { v: RESEARCH_DETAILS_VERSION, ...visible } : versioned;
	return { content: [{ type: "text" as const, text: JSON.stringify(shown, null, 2) }], details: versioned };
}
