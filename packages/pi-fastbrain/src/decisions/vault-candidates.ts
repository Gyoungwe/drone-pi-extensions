import { doubleScrubText } from "./corpus-store.js";
import { isObj } from "./parser.js";

interface VaultLookup {
	query(query: string, input: unknown, cwd: string): Promise<unknown>;
}
export type KnowledgeReader = VaultLookup;
export interface Scope {
	projectTrusted?: boolean;
	projectAliases?: (cwd: string, trusted: boolean) => Promise<readonly string[]>;
}
export interface RecallCandidateItem {
	readonly id: string;
	readonly title?: string;
	readonly path?: string;
	readonly summary: string;
	readonly source: "vault" | "session" | "temporal";
	/** Set only by a provider that has already verified the candidate's current-project ownership. */
	readonly projectScoped?: boolean;
	readonly scope?: "project" | "shared";
	readonly matchedScope?: "project" | "shared" | "other-project";
	readonly projectId?: string;
	readonly lexicalScore?: number;
	readonly projectTag?: string;
	readonly projectPath?: string;
}

export interface RecallCandidatesRequest {
	readonly v: 1;
	readonly query: string;
	readonly sessionId?: string;
	readonly projectTrusted?: boolean;
	readonly projectTags?: readonly string[];
	readonly needVault: boolean;
	readonly needSessionRecall: boolean;
	readonly needTemporal: boolean;
	readonly limit: number;
	add(items: readonly RecallCandidateItem[]): void;
	setHasVault?(hasVault: boolean): void;
	setKnowledgeCount?(count: number): void;
	/** Optional async provider registration; host listeners may pass a promise resolved within timeout. */
	waitUntil?(promise: Promise<unknown>): void;
}

export const MAX_VAULT_CANDIDATES = 12;
const MAX_SNIPPET_CHARS = 200;

const trimStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

export function hasBoundVault(binding: unknown): boolean {
	if (!isObj(binding) || binding.state === "unconfigured" || binding.bound === false) return false;
	if (binding.state === "bound" || binding.bound === true) return true;
	if (["vault", "vaultRoot", "root", "dir", "vaultId", "path"].some((k) => Boolean(trimStr(binding[k])))) {
		return true;
	}
	return isObj(binding.binding) && hasBoundVault(binding.binding);
}

export function extractBindingRevision(binding: unknown): number | undefined {
	if (!isObj(binding)) return undefined;
	if (typeof binding.revision === "number" && Number.isFinite(binding.revision)) return binding.revision;
	return isObj(binding.binding) ? extractBindingRevision(binding.binding) : undefined;
}

function extractRawHits(raw: unknown): unknown[] {
	if (Array.isArray(raw)) return raw;
	if (!isObj(raw)) return [];
	for (const key of ["hits", "results", "items", "notes"]) {
		if (Array.isArray(raw[key])) return raw[key] as unknown[];
	}
	return [];
}

export function normalizeVaultCandidates(raw: unknown, limit: number): RecallCandidateItem[] {
	const out: RecallCandidateItem[] = [];
	const cap = Math.min(MAX_VAULT_CANDIDATES, Math.max(1, limit));
	for (const hit of extractRawHits(raw)) {
		if (out.length >= cap) break;
		if (!isObj(hit)) continue;
		const path = trimStr(hit.path);
		const title = trimStr(hit.title);
		const scope = hit.scope === "project" || hit.scope === "shared" ? hit.scope : undefined;
		const matchedScope =
			hit.matchedScope === "project" || hit.matchedScope === "shared" || hit.matchedScope === "other-project"
				? hit.matchedScope
				: undefined;
		const projectId = trimStr(hit.projectId);
		const lexicalScore =
			typeof hit.lexicalScore === "number" && Number.isFinite(hit.lexicalScore)
				? hit.lexicalScore
				: undefined;
		const projectTag = trimStr(hit.projectTag);
		const projectPath = trimStr(hit.projectPath) || trimStr(hit.projectRoot) || trimStr(hit.cwd);
		const id = trimStr(hit.id) || path || title;
		if (!id) continue;
		const rawSnippet =
			[hit.snippet, hit.excerpt, hit.summary, hit.text].find(
				(v): v is string => typeof v === "string" && v.length > 0,
			) ||
			title ||
			path ||
			id;
		out.push({
			id: doubleScrubText(id, 120),
			...(title ? { title: doubleScrubText(title, 120) } : {}),
			...(path ? { path: doubleScrubText(path, 160) } : {}),
			...(scope ? { scope } : {}),
			...(matchedScope ? { matchedScope } : {}),
			...(projectId ? { projectId: doubleScrubText(projectId, 120) } : {}),
			...(lexicalScore !== undefined ? { lexicalScore } : {}),
			...(projectTag ? { projectTag: doubleScrubText(projectTag, 240) } : {}),
			...(projectPath ? { projectPath: doubleScrubText(projectPath, 500) } : {}),
			summary: doubleScrubText(rawSnippet, MAX_SNIPPET_CHARS),
			source: "vault",
		});
	}
	return out;
}
