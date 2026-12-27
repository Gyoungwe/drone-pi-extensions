import { randomUUID } from "node:crypto";
import type { KnowledgeBinding } from "./config.js";
import { type ReadNoteResult, validateNote } from "./files.js";
import * as policy from "./wiki-policy.js";
import {
	classifyKnowledgeProposalTier,
	decorateK1AutoNote,
	type KnowledgeProposalTier,
} from "./wiki-tier.js";
import { MAX_WORKSPACE_SOURCES, validateWorkspaceSourcePaths } from "./wiki-workspace-sources.js";

export interface DraftSource {
	kind?: "vault" | "workspace";
	path: string;
	startLine: number;
	endLine: number;
	hash: string;
	bytes?: number;
	excerptHash?: string;
}

export function validateWikiSourcePaths(paths: unknown): void {
	policy.checkSources(paths, (entries, index) => {
		try {
			validateNote(entries[index]);
			return true;
		} catch {
			return false;
		}
	});
}

export function validateProposalSourceInputs(
	sourcePaths: unknown,
	workspaceSources: unknown,
): { vaultPaths: string[]; workspacePaths: string[] } {
	if (sourcePaths !== undefined && !Array.isArray(sourcePaths)) validateWikiSourcePaths(sourcePaths);
	if (workspaceSources !== undefined && !Array.isArray(workspaceSources))
		validateWorkspaceSourcePaths(workspaceSources);
	const vaultList = Array.isArray(sourcePaths) ? sourcePaths : [];
	const workspaceList = Array.isArray(workspaceSources) ? workspaceSources : [];
	if (!vaultList.length && !workspaceList.length) validateWikiSourcePaths(vaultList);
	if (vaultList.length + workspaceList.length > MAX_WORKSPACE_SOURCES) {
		throw Object.assign(
			new Error(
				`Supply at most ${MAX_WORKSPACE_SOURCES} total sources across source_paths and workspace_sources`,
			),
			{ code: "source-note-required", field: "source_paths", retryable: false },
		);
	}
	if (vaultList.length) validateWikiSourcePaths(vaultList);
	if (workspaceList.length) validateWorkspaceSourcePaths(workspaceList);
	return {
		vaultPaths: vaultList as string[],
		workspacePaths: workspaceList as string[],
	};
}

export function readWikiDraft(input: Record<string, unknown>, sources: DraftSource[], path: string) {
	if (
		sources.some(
			(source) => (source.kind !== "workspace" && source.path === path) || /[[\]#|\r\n]/.test(source.path),
		)
	)
		throw new Error("A Wiki cannot cite itself or an ambiguous link path");
	if (
		sources.every(
			(source) =>
				source.kind !== "workspace" &&
				(/(?:^|\/)Wiki\//.test(source.path) || /(?:^|\/)(?:Home|Index|Context)\.md$/.test(source.path)),
		)
	)
		throw new Error("Read at least one underlying evidence/source note, not only Wiki or navigation");
	const { title, markdown, rationale } = input;
	if (typeof title !== "string" || !title.trim() || title.length > 200 || /[\r\n]/.test(title))
		throw new Error("A single-line Wiki title is required");
	if (!isDraftMarkdown(markdown, 24000))
		throw new Error("Wiki candidate must contain 1–24000 characters and no managed markers");
	if (typeof rationale !== "string" || !rationale.trim() || rationale.length > 1000)
		throw new Error("A concise change rationale is required");
	return { title, markdown, rationale };
}

function isDraftMarkdown(markdown: unknown, maxLength: number): markdown is string {
	return (
		typeof markdown === "string" &&
		!!markdown.trim() &&
		markdown.length <= maxLength &&
		!markdown.includes("<!-- pi-agent:managed:")
	);
}

function proposedText(original: string | null, title: string, body: string, refs: string): string {
	return policy.withManagedWikiBlock(original, title, `${body}\n\n## Sources\n${refs}`.trim());
}

function sourceReferences(sources: DraftSource[]): string {
	return sources
		.map((source) =>
			source.kind === "workspace"
				? `- \`[workspace] ${source.path}\` · ${source.bytes ?? 0} bytes · sha256 ${source.hash}`
				: `- [[${source.path.slice(0, -3)}]] · lines ${source.startLine}–${source.endLine} · sha256 ${source.hash}`,
		)
		.join("\n");
}

function sealWikiDraft<Proposal extends policy.WikiProposalShape & { after: string }>(proposal: Proposal) {
	return {
		...proposal,
		afterHash: policy.wikiContentHash(proposal.after),
		proposalHash: policy.immutableWikiProposalHash(proposal),
	};
}

export interface BuildWikiDraftOptions {
	reviewMode?: "automatic" | "strict";
	batchId?: string;
	multiFile?: boolean;
}

export function buildWikiDraft(
	binding: KnowledgeBinding,
	project: string,
	path: string,
	{ title, markdown, rationale }: ReturnType<typeof readWikiDraft>,
	original: ReadNoteResult | null,
	sources: DraftSource[],
	options: BuildWikiDraftOptions = {},
) {
	if (original && original.bytes > 64 * 1024)
		throw new Error("Existing Wiki exceeds the bounded review size; split it before editing");
	if (original && policy.managedParts(original.text).body.length > 24000)
		throw new Error("Existing generated block exceeds the review size");
	const id = randomUUID();
	const refs = sourceReferences(sources);
	const rawAfter = proposedText(
		original?.text ?? null,
		title.trim(),
		policy.stripManagedHeader(markdown),
		refs,
	);
	const { tier } = classifyKnowledgeProposalTier({
		originalContent: original?.text ?? null,
		proposedContent: rawAfter,
		path,
		project,
		reviewMode: options.reviewMode,
		multiFile: options.multiFile,
		sources,
	});
	const after = tier === "K1" ? decorateK1AutoNote(rawAfter, id) : rawAfter;
	return sealWikiDraft({
		id,
		status: "pending",
		vaultId: binding.vaultId,
		bindingRevision: binding.revision,
		project,
		path,
		title: title.trim(),
		rationale: rationale.trim(),
		createdAt: Date.now(),
		sources,
		before: original?.text ?? null,
		beforeHash: original?.hash ?? null,
		after,
		tier,
		...(options.batchId ? { batchId: options.batchId } : {}),
		...(options.multiFile ? { multiFile: true } : {}),
	});
}

export function mergeWikiDraft(
	proposal: ReturnType<typeof buildWikiDraft>,
	newSources: DraftSource[],
	markdown: unknown,
	rationale: unknown,
	reviewMode: "automatic" | "strict" = "automatic",
) {
	const sourceKey = (source: DraftSource) =>
		`${source.kind === "workspace" ? "workspace" : "vault"}:${source.path}`;
	const byPath = new Map(proposal.sources.map((source) => [sourceKey(source), source]));
	for (const source of newSources) byPath.set(sourceKey(source), source);
	const sources = [...byPath.values()];
	if (sources.length > 12)
		throw new Error(
			"Pending topic reached the 12-source review budget; review it before adding another round",
		);
	if (!isDraftMarkdown(markdown, 12000))
		throw new Error("Incremental topic summary must contain 1–12000 characters and no managed markers");
	if (typeof rationale !== "string" || !rationale.trim() || rationale.length > 1000)
		throw new Error("A concise merge rationale is required");
	const prior = policy
		.managedParts(proposal.after)
		.body.replace(/\n\n## Sources\n[\s\S]*$/, "")
		.trim();
	const update = `## Research update · ${new Date().toISOString()}\n\n${policy.stripManagedHeader(markdown)}`;
	const merged = [prior, update].filter(Boolean).join("\n\n");
	if (merged.length > 22000)
		throw new Error("Pending topic synthesis is too large; review it before adding another round");
	const refs = sourceReferences(sources);
	const rawAfter = proposedText(proposal.before, proposal.title, merged, refs);
	const tier: KnowledgeProposalTier = classifyKnowledgeProposalTier({
		originalContent: proposal.before,
		proposedContent: rawAfter,
		path: proposal.path,
		project: proposal.project,
		reviewMode,
		multiFile: proposal.multiFile === true,
		sources,
	}).tier;
	const after = tier === "K1" ? decorateK1AutoNote(rawAfter, proposal.id) : rawAfter;
	return sealWikiDraft({
		...proposal,
		createdAt: Date.now(),
		rationale: `${proposal.rationale}\n\nAccumulated research round: ${rationale.trim()}`.slice(0, 1000),
		sources,
		after,
		tier,
	});
}
