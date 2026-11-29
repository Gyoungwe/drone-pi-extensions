import { createHash } from "node:crypto";
import type { KnowledgeNoteReadResult, KnowledgeReadReceipt, KnowledgeTicketState } from "./service-types.js";

/** Records the ticket's read receipt for a page returned by `KnowledgeService.read`. */
export function recordReadReceipt(
	state: KnowledgeTicketState,
	path: string,
	page: KnowledgeNoteReadResult,
): void {
	// Only returned, non-empty content earns a receipt; title hits and empty ranges do not.
	if (
		!page.missing &&
		page.text?.trim() &&
		page.endLine !== undefined &&
		page.startLine !== undefined &&
		page.endLine >= page.startLine
	) {
		// The worker hashes every page it returns with text.
		const hash = page.hash as string;
		const previous = state.reads.get(path);
		const receipt: KnowledgeReadReceipt = {
			path,
			paperDois: [
				...new Set([
					...(page.text.match(/10\.\d{4,9}\/[^\s<>"\]]+/gi) || []),
					...(previous?.hash === hash ? previous.paperDois || [] : []),
				]),
			],
			hash,
			startLine: page.startLine,
			endLine: page.endLine,
			excerptHash: createHash("sha256").update(page.text).digest("hex"),
		};
		state.reads.delete(path);
		state.reads.set(path, receipt);
		// The loop runs only while the map holds entries, so the first key exists.
		while (state.reads.size > 128) state.reads.delete(state.reads.keys().next().value as string);
		if (state.linkedWiki.includes(path)) state.readWiki.set(path, receipt);
	}
}
