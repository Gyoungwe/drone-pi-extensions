import type { KnowledgeBinding } from "./config.js";
import { canRead, validateNote } from "./files.js";
import * as wikiPolicy from "./wiki-policy.js";
import { MAX_WORKSPACE_SOURCES, validateWorkspaceSourceReceipt } from "./wiki-workspace-sources.js";

export { managedParts, targetWikiPath as targetPath } from "./wiki-policy.js";

/** Storage is scoped by the caller; returned proposals remain untrusted persisted content. */
export function createWikiReviewReader(
	storage: {
		read(path: string): Promise<any | undefined>;
		list(path: string): Promise<string[]>;
	},
	currentNote: (service: any, path: string) => Promise<{ hash: string } | null>,
) {
	async function loadProposal(service: { binding: KnowledgeBinding }, id: string, project: string) {
		wikiPolicy.checkWikiProposalId(id);
		const base = `${service.binding.vaultId}/wiki-review`;
		const pending = await storage.read(`${base}/pending/${id}.json`);
		const p = pending === undefined ? await storage.read(`${base}/reviewed/${id}.json`) : pending;
		if (p === undefined) throw new Error("Wiki proposal does not exist");
		if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("Invalid Wiki proposal document");
		if (
			p.id !== id ||
			p.project !== project ||
			p.vaultId !== service.binding.vaultId ||
			p.bindingRevision !== service.binding.revision
		)
			throw new Error("Proposal belongs to a different project or binding");
		if (!Array.isArray(p.sources) || p.sources.length === 0 || p.sources.length > MAX_WORKSPACE_SOURCES)
			throw new Error("Invalid Wiki proposal sources");
		wikiPolicy.targetWikiPath(p.path, project);
		const beforeValid =
			p.before === null
				? p.beforeHash === null || p.beforeHash === undefined
				: typeof p.before === "string" && wikiPolicy.wikiContentHash(p.before) === p.beforeHash;
		if (
			wikiPolicy.immutableWikiProposalHash(p) !== p.proposalHash ||
			typeof p.after !== "string" ||
			wikiPolicy.wikiContentHash(p.after) !== p.afterHash ||
			!beforeValid
		)
			throw new Error("Wiki proposal content changed");
		return p;
	}
	async function previewWikiProposal(service: { binding: KnowledgeBinding }, id: string, project: string) {
		const p = await loadProposal(service, id, project);
		const now = Date.now(),
			target = await currentNote(service, p.path);
		const sources = [];
		for (const source of p.sources) {
			if (source?.kind === "workspace") {
				validateWorkspaceSourceReceipt(source);
				sources.push({
					...source,
					currentHash: source.hash,
					changed: false,
					error: null,
				});
				continue;
			}
			if (!source || typeof source !== "object" || (source.kind !== undefined && source.kind !== "vault")) {
				throw new Error("Unsupported Wiki proposal source kind");
			}
			validateNote(source.path);
			if (!canRead(source.path, project)) throw new Error("Proposal source is outside the current project");
			const current = await currentNote(service, source.path);
			sources.push({
				...source,
				currentHash: current?.hash || null,
				changed: !current || current.hash !== source.hash,
				error: null,
			});
		}
		const expired = now > p.createdAt + wikiPolicy.WIKI_PROPOSAL_MAX_AGE,
			targetChanged = (target?.hash ?? null) !== (p.beforeHash ?? null) && target?.hash !== p.afterHash;
		const protectedText =
			p.before === null
				? ""
				: p.before.replace(
						/<!-- pi-agent:managed:start -->[\s\S]*?<!-- pi-agent:managed:end -->/,
						"（此处为智能体托管区）",
					);
		return {
			id: p.id,
			path: p.path,
			project,
			status: p.status,
			proposalHash: p.proposalHash,
			title: p.title,
			rationale: p.rationale,
			before: wikiPolicy.managedParts(p.before || "").body,
			after: wikiPolicy.managedParts(p.after).body,
			sources,
			protectedText,
			expired,
			targetChanged,
			canApply: p.status === "pending" && !expired && !targetChanged && !sources.some((s) => s.changed),
			expiresAt: p.createdAt + wikiPolicy.WIKI_PROPOSAL_MAX_AGE,
			scientificallyVerified: false as const,
			...(p.tier ? { tier: p.tier } : {}),
			...(p.batchId ? { batchId: p.batchId } : {}),
		};
	}
	async function listWikiProposals(service: { binding: KnowledgeBinding }, project: string) {
		let names;
		try {
			names = await storage.list(`${service.binding.vaultId}/wiki-review/pending`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { items: [], problems: [] };
			throw error;
		}
		const items = [],
			problems = [];
		for (const name of names
			.filter((name) => /^[0-9a-f-]{36}\.json$/.test(name))
			.sort()
			.slice(0, wikiPolicy.MAX_PENDING_WIKI_PROPOSALS)) {
			let p;
			try {
				p = await storage.read(`${service.binding.vaultId}/wiki-review/pending/${name}`);
			} catch (error) {
				// Only corrupt persisted JSON becomes a row diagnostic; revoked authority fails the read.
				if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ESTATECORRUPTED")
					throw error;
				problems.push({
					id: name.slice(0, -5),
					error: "Wiki proposal JSON is corrupt",
				});
				continue;
			}
			try {
				if (p === undefined) throw new Error("Wiki proposal disappeared; refresh the list");
				if (!p || typeof p !== "object" || Array.isArray(p))
					throw new Error("Invalid Wiki proposal document");
				if (p.status === "rejected" || p.status === "applied") continue;
				if (p.project !== project) continue;
				if (p.vaultId !== service.binding.vaultId || p.id !== name.slice(0, -5))
					throw new Error("Proposal belongs to a different binding or filename");
				if (!Array.isArray(p.sources) || p.sources.length === 0 || p.sources.length > MAX_WORKSPACE_SOURCES)
					throw new Error("Invalid Wiki proposal sources");
				wikiPolicy.targetWikiPath(p.path, project);
				if (wikiPolicy.immutableWikiProposalHash(p) !== p.proposalHash)
					throw new Error("Wiki proposal content changed");
				items.push({
					id: p.id,
					path: p.path,
					title: p.title,
					proposalHash: p.proposalHash,
					status: p.status,
					expiresAt: p.createdAt + wikiPolicy.WIKI_PROPOSAL_MAX_AGE,
					expired: Date.now() > p.createdAt + wikiPolicy.WIKI_PROPOSAL_MAX_AGE,
					bindingChanged: p.bindingRevision !== service.binding.revision,
					...(p.tier ? { tier: p.tier } : {}),
					...(p.batchId ? { batchId: p.batchId } : {}),
				});
			} catch (error) {
				problems.push({ id: name.slice(0, -5), error: (error as Error).message });
			}
		}
		return { items, problems };
	}

	return { loadProposal, previewWikiProposal, listWikiProposals };
}
