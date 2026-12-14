import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type {
	KnowledgeHookContext as Context,
	KnowledgeToolArgs,
	KnowledgeToolEvent,
} from "./knowledge-interface-shared.js";
import { autoWikiCandidate, type DeliverySession } from "./knowledge-interface-wiki-delivery.js";

const SHA256_RE = /^[a-f0-9]{64}$/iu;

interface ReceiptSource {
	readonly path: string;
	readonly sha256: string;
}

function sha256Hex(content: string | Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

function extractReceiptSources(raw: unknown): ReceiptSource[] {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
	const receipt = raw as { sources?: unknown };
	if (!Array.isArray(receipt.sources)) return [];
	const out: ReceiptSource[] = [];
	for (const item of receipt.sources) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as { path?: unknown; sha256?: unknown };
		if (
			typeof rec.path === "string" &&
			rec.path.trim() &&
			typeof rec.sha256 === "string" &&
			SHA256_RE.test(rec.sha256)
		) {
			out.push({ path: rec.path.trim(), sha256: rec.sha256.toLowerCase() });
		}
	}
	return out;
}

async function readVerifiedWorkspaceFile(
	cwd: string,
	relOrAbsPath: string,
	expectedSha256: string,
): Promise<string | null> {
	if (!SHA256_RE.test(expectedSha256)) return null;
	let rootReal: string;
	let targetReal: string;
	try {
		rootReal = await realpath(resolve(cwd));
		targetReal = await realpath(resolve(rootReal, relOrAbsPath));
	} catch {
		return null;
	}
	const rel = relative(rootReal, targetReal);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
	const text = await readFile(targetReal, "utf8");
	return sha256Hex(text) === expectedSha256.toLowerCase() ? text : null;
}

async function matchReadEvidence(s: DeliverySession, ctx: Context, receiptSources: readonly ReceiptSource[]) {
	const readEvidence = await s.current.service.currentReadEvidence(s.current.ticket, ctx.cwd, { limit: 12 });
	const matchedSources = readEvidence.sources.filter((source) =>
		receiptSources.some(
			(bound) =>
				bound.sha256 === String(source.hash || "").toLowerCase() &&
				(bound.path === source.path ||
					bound.path.endsWith(`/${source.path}`) ||
					source.path.endsWith(`/${bound.path}`)),
		),
	);
	return matchedSources.length > 0 ? { ...readEvidence, sources: matchedSources } : null;
}

async function deliverResearchNoteReceipt(
	s: DeliverySession,
	details: Record<string, unknown>,
	ctx: Context,
	args: KnowledgeToolArgs,
): Promise<boolean> {
	if (details.status !== "written") return false;
	const notePath = typeof details.path === "string" ? details.path : "";
	const noteSha = typeof details.note_sha256 === "string" ? details.note_sha256 : "";
	const receiptSources = extractReceiptSources(details.delivery_receipt);
	if (!notePath || !noteSha || receiptSources.length === 0) return false;
	const noteBody = await readVerifiedWorkspaceFile(ctx.cwd, notePath, noteSha);
	if (!noteBody) return false;
	const evidence = await matchReadEvidence(s, ctx, receiptSources);
	if (!evidence) return false;
	const argSlug = (args as Record<string, unknown>).slug;
	const slug =
		typeof details.slug === "string" && details.slug
			? details.slug
			: typeof argSlug === "string"
				? argSlug
				: undefined;
	await autoWikiCandidate(s, {
		ctx,
		args: { ...args, summary_markdown: noteBody, ...(slug ? { result_slug: String(slug) } : {}) },
		evidence,
	});
	return true;
}

async function deliverEvidenceCaptureReceipt(
	s: DeliverySession,
	details: Record<string, unknown>,
	ctx: Context,
	args: KnowledgeToolArgs,
): Promise<boolean> {
	const capsulePath = typeof details.capsulePath === "string" ? details.capsulePath : "";
	const capsuleSha = typeof details.capsuleSha256 === "string" ? details.capsuleSha256 : "";
	const receiptSources = extractReceiptSources(details.delivery_receipt);
	if (!capsulePath || !capsuleSha || receiptSources.length === 0) return false;
	const capsuleText = await readVerifiedWorkspaceFile(ctx.cwd, capsulePath, capsuleSha);
	if (!capsuleText) return false;
	const evidence = await matchReadEvidence(s, ctx, receiptSources);
	if (!evidence) return false;
	const summary =
		typeof args.summary_markdown === "string" && args.summary_markdown.trim()
			? args.summary_markdown
			: `Evidence capsule ${String(details.checkpointId || "")} verified (${evidence.sources.length} bound Vault sources).`;
	await autoWikiCandidate(s, { ctx, args: { ...args, summary_markdown: summary }, evidence });
	return true;
}

/**
 * Gate proactive Wiki candidates produced by `research_deposit_research_note` or `evidence_capture`.
 * Strictly requires an active read-permissioned turn (`s.current`), verified on-disk path + SHA-256,
 * and a non-empty intersection with current Vault read evidence. Never fabricates tickets and ignores
 * unreceipted tool outputs such as raw `bash`.
 */
export async function deliverVerifiedSourceReceipt(
	s: DeliverySession,
	event: KnowledgeToolEvent,
	ctx: Context,
	args: KnowledgeToolArgs,
): Promise<boolean> {
	const details = event.result?.details as Record<string, unknown> | undefined;
	if (!details) return false;
	if (event.toolName === "research_deposit_research_note") {
		return deliverResearchNoteReceipt(s, details, ctx, args);
	}
	if (event.toolName === "evidence_capture") {
		return deliverEvidenceCaptureReceipt(s, details, ctx, args);
	}
	return false;
}
