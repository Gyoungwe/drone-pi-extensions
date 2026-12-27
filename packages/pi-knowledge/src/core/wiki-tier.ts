import { redactSecrets } from "@gyoungwe/node-runtime/scrub-secrets";
import { parse as parseYaml } from "yaml";
import { managedParts, targetWikiPath } from "./wiki-policy.js";

export type KnowledgeProposalTier = "K1" | "K2" | "K3";

export interface KnowledgeProposalTierInput {
	originalContent: string | null;
	proposedContent: string;
	path: string;
	project: string;
	reviewMode?: "automatic" | "strict";
	multiFile?: boolean;
	hasWorkspaceSources?: boolean;
	sources?: readonly { kind?: unknown }[];
}

export interface KnowledgeProposalTierResult {
	tier: KnowledgeProposalTier;
	reason: string;
}

const BIDI_OR_INVISIBLE_RE =
	/[\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;
const ACTIVE_INJECTION_RE = /<(?:script|iframe|object|embed)\b|javascript\s*:/iu;
const FRONTMATTER_RE = /^---[ \t]*(\r?\n)([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/u;
const EMPTY_FRONTMATTER_RE = /^---[ \t]*(\r?\n)---[ \t]*(\r?\n|$)/u;

/** Returns true when markdown contains credentials, BiDi/invisible spoofing, or active HTML injection. */
export function hasWikiContentRisk(text: string): boolean {
	if (BIDI_OR_INVISIBLE_RE.test(text) || ACTIVE_INJECTION_RE.test(text)) return true;
	let secretHits = 0;
	redactSecrets(
		text,
		() => {
			secretHits += 1;
		},
		undefined,
		{ highEntropy: false },
	);
	return secretHits > 0;
}

/**
 * Strict Append-Only invariant for K2:
 * Every character of `originalContent` (ignoring only trailing line endings) is preserved byte-for-byte
 * in exact prefix order, with strictly new content appended on a new line after it (0 deletions, 0 in-place edits).
 */
export function isStrictAppendOnly(originalContent: string, proposedContent: string): boolean {
	const originalTrimmedEnd = originalContent.replace(/(?:\r?\n)+$/u, "");
	if (!proposedContent.startsWith(originalTrimmedEnd)) return false;
	const suffix = proposedContent.slice(originalTrimmedEnd.length);
	if (!suffix.trim()) return false;
	if (originalTrimmedEnd.length > 0 && !/^\r?\n/u.test(suffix)) return false;
	return true;
}

function hasWorkspaceSourceInput(input: KnowledgeProposalTierInput): boolean {
	if (input.hasWorkspaceSources === true) return true;
	if (!Array.isArray(input.sources)) return false;
	return input.sources.some((source) => source?.kind === "workspace");
}

function isInboxTargetPath(path: string, project: string): boolean {
	return path.startsWith("Inbox/") || path.startsWith(`Projects/${project}/Inbox/`);
}

function extractFrontmatter(content: string): string | null {
	if (EMPTY_FRONTMATTER_RE.test(content)) return null;
	const match = content.match(FRONTMATTER_RE);
	if (!match) return null;
	const yaml = match[2] ?? "";
	if (/^---[ \t]*$/mu.test(yaml)) return null;
	return yaml;
}

function parseStrictFrontmatter(
	content: string,
): { readonly yaml: string; readonly record: Record<string, unknown> } | null {
	const yaml = extractFrontmatter(content);
	if (yaml === null) return null;
	try {
		const parsed: unknown = parseYaml(yaml);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return { yaml, record: parsed as Record<string, unknown> };
	} catch {
		return null;
	}
}

function hasDroneAutoOrigin(content: string): boolean {
	const fm = parseStrictFrontmatter(content);
	if (!fm) return false;
	return (
		Object.hasOwn(fm.record, "origin") &&
		fm.record.origin === "drone-auto" &&
		/^origin:[ \t]*(?:drone-auto|"drone-auto"|'drone-auto')[ \t]*$/mu.test(fm.yaml)
	);
}

function hasValidManagedMarkers(content: string): boolean {
	try {
		managedParts(content);
		return true;
	} catch {
		return false;
	}
}

function isValidTarget(path: string, project: string): boolean {
	try {
		targetWikiPath(path, project);
		return true;
	} catch {
		return false;
	}
}

/** Pure K1 / K2 / K3 classifier for knowledge proposals. */
export function classifyKnowledgeProposalTier(
	input: KnowledgeProposalTierInput,
): KnowledgeProposalTierResult {
	if (input.reviewMode === "strict") return { tier: "K3", reason: "strict-review" };
	if (input.multiFile === true) return { tier: "K3", reason: "multi-file-refactor" };
	if (!isValidTarget(input.path, input.project)) return { tier: "K3", reason: "invalid-target-path" };
	if (hasWikiContentRisk(input.proposedContent)) return { tier: "K3", reason: "content-safety-risk" };
	if (!hasValidManagedMarkers(input.proposedContent))
		return { tier: "K3", reason: "invalid-managed-markers" };

	if (input.originalContent === null) {
		return { tier: "K1", reason: "pure-new-note" };
	}

	if (hasWorkspaceSourceInput(input)) {
		return { tier: "K3", reason: "workspace-source-existing-note" };
	}

	if (isStrictAppendOnly(input.originalContent, input.proposedContent)) {
		if (!isInboxTargetPath(input.path, input.project) && !hasDroneAutoOrigin(input.originalContent)) {
			return { tier: "K3", reason: "core-wiki-modify" };
		}
		return { tier: "K2", reason: "strict-append-only" };
	}

	return { tier: "K3", reason: "prose-rewrite" };
}

/** Validate an optional batchId used to group related proposals into a change set. */
export function normalizeBatchId(batchId: unknown): string | undefined {
	if (batchId === undefined || batchId === null || batchId === "") return undefined;
	if (typeof batchId !== "string") throw new Error("Invalid Wiki proposal batchId");
	const trimmed = batchId.trim();
	if (!trimmed || trimmed.length > 128 || /[\r\n\0]/.test(trimmed))
		throw new Error("Invalid Wiki proposal batchId");
	return trimmed;
}

/**
 * Ensures K1 auto-written notes carry YAML frontmatter:
 * `origin: drone-auto`, `status: draft`, `proposal_id: <uuid>`,
 * preserving any existing YAML frontmatter cleanly without duplicating `---` blocks.
 */
export function decorateK1AutoNote(content: string, proposalId: string): string {
	if (typeof proposalId !== "string" || !proposalId.trim() || /[\r\n]/.test(proposalId)) {
		throw new Error("Invalid proposalId for K1 frontmatter decoration");
	}
	const cleanId = proposalId.trim();
	const desired: readonly [string, string][] = [
		["origin", "drone-auto"],
		["status", "draft"],
		["proposal_id", cleanId],
	];

	const emptyMatch = content.match(EMPTY_FRONTMATTER_RE);
	if (emptyMatch) {
		const nl = emptyMatch[1] ?? "\n";
		const after = content.slice(emptyMatch[0].length);
		const block = desired.map(([k, v]) => `${k}: ${v}`).join(nl);
		return `---${nl}${block}${nl}---${emptyMatch[2] ?? nl}${after}`;
	}

	const match = content.match(FRONTMATTER_RE);
	if (!match) {
		const nl = content.includes("\r\n") ? "\r\n" : "\n";
		const block = desired.map(([k, v]) => `${k}: ${v}`).join(nl);
		return `---${nl}${block}${nl}---${nl}${nl}${content}`;
	}

	const nl = match[1] ?? "\n";
	const rawYaml = match[2] ?? "";
	const tailNewline = match[3] ?? nl;
	const rest = content.slice(match[0].length);
	const lines = rawYaml.split(/\r?\n/u);
	const seen = new Set<string>();
	const updated = lines.map((line) => {
		for (const [key, value] of desired) {
			if (new RegExp(`^${key}\\s*:`, "u").test(line)) {
				seen.add(key);
				return `${key}: ${value}`;
			}
		}
		return line;
	});
	for (const [key, value] of desired) {
		if (!seen.has(key)) updated.push(`${key}: ${value}`);
	}
	return `---${nl}${updated.join(nl)}${nl}---${tailNewline}${rest}`;
}

/** Verifies K1 auto-write frontmatter carries origin: drone-auto, status: draft, and proposal_id. */
export function hasK1AutoFrontmatter(content: string): boolean {
	const fm = parseStrictFrontmatter(content);
	if (!fm) return false;
	const proposalId = Object.hasOwn(fm.record, "proposal_id") ? fm.record.proposal_id : undefined;
	const validProposalId =
		(typeof proposalId === "string" || (typeof proposalId === "number" && Number.isFinite(proposalId))) &&
		String(proposalId).trim().length > 0 &&
		!/\s/u.test(String(proposalId));
	return (
		Object.hasOwn(fm.record, "origin") &&
		fm.record.origin === "drone-auto" &&
		Object.hasOwn(fm.record, "status") &&
		fm.record.status === "draft" &&
		validProposalId &&
		/^origin:[ \t]*(?:drone-auto|"drone-auto"|'drone-auto')[ \t]*$/mu.test(fm.yaml) &&
		/^status:[ \t]*(?:draft|"draft"|'draft')[ \t]*$/mu.test(fm.yaml) &&
		/^proposal_id:[ \t]*\S+[ \t]*$/mu.test(fm.yaml)
	);
}
