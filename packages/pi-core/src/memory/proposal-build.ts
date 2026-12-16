import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isValidMemoryHost, type MemoryType } from "./entries.js";
import { validateMemoryWrite } from "./guard.js";
import type { MemoryLayer } from "./locations.js";
import {
	buildProposalResolutionKey,
	inferSuggestedLayer,
	inferSuggestedType,
	isMemoryLayer,
	isMemoryType,
	normalizeProposalText,
} from "./proposal-meta.js";
import { MAX_USER_QUOTE_CHARS, type MemoryProposalBasis, MemoryProposalError } from "./proposals.js";

/** A deterministic proposal, e.g. an option the user explicitly picked in a structured `ask_user`. */
export interface MemoryProposalDraftInput {
	title: string;
	content: string;
	basis: MemoryProposalBasis;
	userQuote?: string;
	sourceSessionId?: string;
	sourceProjectCwd?: string;
	suggestedType?: MemoryType;
	suggestedLayer?: MemoryLayer;
	host?: string;
	gateTraceId?: string;
	traceId?: string;
}

const reject = (why: string): never => {
	throw new MemoryProposalError("PROPOSAL_REJECTED", `memory proposal rejected: ${why}`);
};

/**
 * The `pi-core.memory-proposal.v1` entry data for a host-made proposal. Runs the same write guard
 * as `memory_save` (credentials, invisible Unicode, section tags) on title, content and quote, so a
 * proposal that could never be saved is never shown; nothing is written here.
 */
export function buildMemoryProposalData(input: MemoryProposalDraftInput): Record<string, unknown> {
	const title = normalizeProposalText(input.title ?? "");
	const content = (input.content ?? "").replaceAll(/\r\n?/gu, "\n").trim();
	if (!title || !content) reject("title and content are required");
	if (title.length > 80 || content.length > 2000) reject("title ≤ 80 and content ≤ 2000 characters");
	if (input.basis !== "user-stated" && input.basis !== "ask-user-confirmed") reject("unknown basis");
	const userQuote = input.userQuote?.trim().slice(0, MAX_USER_QUOTE_CHARS) || undefined;
	const check = validateMemoryWrite({ name: title, description: userQuote, body: content });
	if (!check.ok) reject(check.reason);
	const suggestedType = isMemoryType(input.suggestedType)
		? input.suggestedType
		: inferSuggestedType({ name: title, body: content, userQuote });
	const suggestedLayer = isMemoryLayer(input.suggestedLayer)
		? input.suggestedLayer
		: inferSuggestedLayer(suggestedType, { name: title, body: content });
	const host = input.host?.trim() || undefined;
	if (host && (suggestedType !== "reference" || !isValidMemoryHost(host)))
		reject('`host` must be an SSH alias on a "reference" proposal');
	const cwd = input.sourceProjectCwd?.trim() || undefined;
	if (cwd && (!isAbsolute(cwd) || cwd.includes("\0"))) reject("sourceProjectCwd must be an absolute path");
	const traceId = input.traceId?.trim() || randomUUID();
	return {
		v: 1,
		traceId,
		...(input.gateTraceId ? { gateTraceId: input.gateTraceId } : {}),
		suggestedTitle: title,
		suggestedContent: content,
		suggestedType,
		suggestedLayer,
		resolutionKey: buildProposalResolutionKey({
			name: title,
			body: content,
			type: suggestedType,
			layer: suggestedLayer,
		}),
		basis: input.basis,
		...(userQuote ? { userQuote } : {}),
		...(input.sourceSessionId?.trim() ? { sourceSessionId: input.sourceSessionId.trim() } : {}),
		...(cwd ? { sourceProjectCwd: cwd } : {}),
		...(host ? { host } : {}),
	};
}
