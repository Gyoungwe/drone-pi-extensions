// Structural ports, record shapes and checks moved verbatim out of wiki-review.ts.
import type { KnowledgeBinding } from "./config.js";
import { canRead, validateNote } from "./files.js";
import type { KnowledgeService } from "./service.js";
import type { WikiReviewPorts } from "./wiki-review-ports.js";
import {
	classifyKnowledgeProposalTier,
	hasK1AutoFrontmatter,
	hasWikiContentRisk,
	type KnowledgeProposalTier,
	type KnowledgeProposalTierResult,
} from "./wiki-tier.js";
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
	batchId?: unknown;
	multiFile?: unknown;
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
	beforeHash: string | null;
	afterHash: string;
	reviewedAt: number;
	reviewMethod: string;
	tier?: KnowledgeProposalTier;
	batchId?: string;
	autoApplied?: boolean;
}

export function resolveProposalTier(
	p: {
		path: string;
		project: string;
		before: string | null;
		after: string;
		sources: readonly { kind?: unknown }[];
		multiFile?: boolean;
	},
	liveOriginal: string | null,
	reviewMode: "automatic" | "strict",
): KnowledgeProposalTierResult {
	return classifyKnowledgeProposalTier({
		originalContent: liveOriginal,
		proposedContent: p.after,
		path: p.path,
		project: p.project,
		reviewMode,
		multiFile: p.multiFile === true,
		sources: p.sources,
	});
}

export function assertAutoApplyAllowed(
	reviewMode: "automatic" | "strict",
	liveTier: KnowledgeProposalTierResult,
	afterText: string,
	recovered: boolean,
	hasCurrent: boolean,
): void {
	if (reviewMode !== "automatic") throw new Error("Strict review requires confirmation");
	if (hasWikiContentRisk(afterText))
		throw new Error("Wiki proposal content failed safety guard; human review required");
	if (liveTier.tier === "K3") {
		throw new Error(
			liveTier.reason === "workspace-source-existing-note"
				? "Workspace-sourced updates to existing Wiki pages require human review"
				: liveTier.reason === "core-wiki-modify"
					? "Modifying an existing core Wiki page requires human review"
					: "Existing prose rewrite or multi-file change requires confirmation",
		);
	}
	if (liveTier.tier === "K1" && !recovered && hasCurrent)
		throw new Error("Existing page cannot be auto-written as K1; confirmation required");
	if (liveTier.tier === "K1" && !recovered && !hasK1AutoFrontmatter(afterText))
		throw new Error("K1 auto-apply requires drone-auto draft frontmatter; human review required");
}

export async function writeWithK2Snapshot(
	io: WikiReviewPorts,
	root: string,
	p: { id: string; before: string | null; beforeHash: string | null },
	snapshotK2: boolean,
	review: WikiReviewAuthority,
	writeOp: () => Promise<void>,
): Promise<void> {
	const reviewPath = `${root}/reviewed/${p.id}.json`;
	if (snapshotK2) {
		const current = await io.state.read(reviewPath);
		await io.state.write(
			reviewPath,
			{
				...p,
				tier: "K2",
				status: "applying",
				autoApplied: true,
				reviewMethod: review.actor,
				humanReviewed: false,
				scientificallyVerified: false,
			},
			current?.version ?? null,
		);
	}
	try {
		await writeOp();
	} catch (writeErr) {
		if (snapshotK2) {
			const snap = await io.state.read(reviewPath).catch(() => null);
			if (snap) await io.state.remove(reviewPath, snap.version).catch(() => undefined);
		}
		throw writeErr;
	}
}

export async function finalizeAppliedProposal(
	service: IndexedService,
	p: { id: string; path: string; proposalHash: string; tier?: KnowledgeProposalTier; batchId?: string },
	review: WikiReviewAuthority,
	tier: KnowledgeProposalTier,
	recovered: boolean,
	recordFinish: () => Promise<void>,
) {
	let reviewRecorded = true,
		recordError: string | null = null,
		indexed = true,
		indexError: string | null = null;
	try {
		await recordFinish();
	} catch (error) {
		reviewRecorded = false;
		recordError = errorMessage(error);
	}
	try {
		await service.request("changed", { paths: [p.path] });
	} catch (error) {
		indexed = false;
		indexError = errorMessage(error);
	}
	return {
		id: p.id,
		status: "applied",
		path: p.path,
		tier,
		...(p.batchId ? { batchId: p.batchId } : {}),
		autoApplied: review.actor === "automatic",
		vaultWritten: true,
		recovered,
		reviewRecorded,
		recordError,
		indexed,
		indexError,
		scientificallyVerified: false,
		humanReviewed: review.actor === "human",
		reviewMethod: review.actor,
		maintenance: "queued",
	};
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
