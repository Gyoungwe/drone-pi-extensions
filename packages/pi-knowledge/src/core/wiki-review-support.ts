// Structural ports, record shapes and checks moved verbatim out of wiki-review.ts.
import type { KnowledgeBinding } from "./config.js";
import { canRead, validateNote } from "./files.js";
import type { KnowledgeService } from "./service.js";
import { MAX_WORKSPACE_SOURCES, validateWorkspaceSourceReceipt } from "./wiki-workspace-sources.js";

export type BoundService = { binding: KnowledgeBinding };
/** Accepts the knowledge service and the desktop review service alike. */
export type IndexedService = BoundService & {
	request(operation: "changed", input: { paths: string[] }): Promise<unknown>;
};
export type StagingService = BoundService & Pick<KnowledgeService, "evidenceReceipts" | "check">;
/** Tool input as the model supplied it; `source_paths` and `workspace_sources` are validated before use. */
export type WikiStageInput = {
	path?: unknown;
	title?: unknown;
	markdown?: unknown;
	rationale?: unknown;
	source_paths?: unknown;
	workspace_sources?: unknown;
};
export interface WikiReviewAuthority {
	actor: string;
	authority?: symbol;
}
export const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code; // fs-style rejections
export const errorMessage = (error: unknown) => (error as Error).message; // read as before for every thrown value

export interface WikiHistoryItem {
	id: string;
	path: string;
	afterHash: string;
	reviewedAt: number;
	reviewMethod: string;
}
export interface WikiMergeInput {
	markdown?: unknown;
	rationale?: unknown;
	source_paths?: unknown;
}
/**
 * Unreachable guard: every prepare caller passes a string project (extension
 * knowledge-interface-turn.ts:104 currentProject(), ui-service knowledgeMaintenanceWiki
 * requireProject(), specialists.ts:309 c.project), so evidence tickets always carry one.
 */
export function requireTicketProject(project: string | null | undefined): asserts project is string {
	if (typeof project !== "string") throw new TypeError("Evidence ticket has no project");
}
export function checkReviewAuthority(review: WikiReviewAuthority, automaticAuthority: symbol) {
	if (
		!["human", "automatic"].includes(review.actor) ||
		(review.actor === "automatic" && review.authority !== automaticAuthority)
	)
		throw new Error("Invalid review authority");
}
export function hasNonVaultSource(sources: unknown): boolean {
	return (
		!Array.isArray(sources) ||
		sources.length === 0 ||
		sources.length > MAX_WORKSPACE_SOURCES ||
		sources.some((source: { kind?: unknown }) => source?.kind !== undefined && source?.kind !== "vault")
	);
}
export async function verifyProposalSources(
	currentNote: (service: BoundService, path: string) => Promise<{ hash: string } | null>,
	service: BoundService,
	p: { sources: { kind?: string; path: string; hash: string; bytes?: number }[]; project: string },
) {
	if (!Array.isArray(p.sources) || p.sources.length === 0 || p.sources.length > MAX_WORKSPACE_SOURCES) {
		throw new Error("Invalid Wiki proposal sources");
	}
	for (const source of p.sources) {
		if (source?.kind === "workspace") {
			validateWorkspaceSourceReceipt(source);
			continue;
		}
		if (!source || typeof source !== "object" || (source.kind !== undefined && source.kind !== "vault")) {
			throw new Error("Unsupported Wiki proposal source kind");
		}
		validateNote(source.path);
		if (!canRead(source.path, p.project)) throw new Error("Source is outside proposal scope");
		const current = await currentNote(service, source.path);
		if (!current || current.hash !== source.hash)
			throw new Error(`Source changed since proposal: ${source.path}`);
	}
}
