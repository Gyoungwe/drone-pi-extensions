import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
/**
 * Full entry (`dist/index.mjs`, docs/PI-EXTENSION-CONVENTIONS.md §5): only what writes — the note
 * deposit, the research run loop with its observing hooks, and the two Zotero writes. The
 * read-only entry registers every reading tool; plain Pi loads both.
 */
export default function piResearch(pi: ExtensionAPI): void;
