import {
	type CitationMatchedSource,
	type CitationValidationStatus,
	type FindingCitation,
	isPlainObject,
	LITERATURE_LOOKUP_TEXT_TOPIC,
} from "./research-ledger-schema.js";

const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const DEFAULT_LOOKUP_TIMEOUT_MS = 150;
const MIN_EFFECTIVE_QUOTE_CHARS = 12;
const MIN_CJK_QUOTE_CHARS = 6;
const EFFECTIVE_CHAR_RE = /[\p{L}\p{N}]/gu;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

const LITERATURE_TOOL_NAMES = new Set([
	"literature_search",
	"literature_fulltext",
	"fetch_content",
	"research_read_source",
	"research_read_pdf_pages",
]);

export interface EventBusLike {
	emit(topic: string, payload: unknown): void;
}

export interface GroundingTextCandidate {
	readonly source: CitationMatchedSource;
	readonly text?: string;
	readonly pages?: readonly string[];
}

export interface GroundingMatchResult {
	readonly validationStatus: CitationValidationStatus;
	readonly matchedSource?: CitationMatchedSource;
	readonly matchedPage?: number;
	readonly overlapHint?: number;
}

export interface HostLiteratureLookupResult {
	readonly abstractText?: string;
	readonly text?: string;
	readonly pages?: readonly string[];
}

/** Normalize literature reference identifiers into canonical `doi:` / `pmid:` / `pmcid:` / `vault:` / `url:` keys. */
export function normalizeRefId(refId: string): string {
	const raw = refId.trim();
	const doiUrl = /^https?:\/\/(?:dx\.)?doi\.org\/(.+)$/iu.exec(raw);
	if (doiUrl?.[1]) return `doi:${doiUrl[1].trim().toLowerCase()}`;
	const doiPref = /^doi:\s*(.+)$/iu.exec(raw);
	if (doiPref?.[1]) return `doi:${doiPref[1].trim().toLowerCase()}`;
	if (/^10\.\d{4,9}\/\S+$/u.test(raw)) return `doi:${raw.toLowerCase()}`;
	const pmidPref = /^pmid:\s*(\d+)$/iu.exec(raw);
	if (pmidPref?.[1]) return `pmid:${pmidPref[1]}`;
	const pmcidPref = /^pmcid:\s*(pmc\d+)$/iu.exec(raw);
	if (pmcidPref?.[1]) return `pmcid:${pmcidPref[1].toUpperCase()}`;
	if (/^pmc\d+$/iu.test(raw)) return `pmcid:${raw.toUpperCase()}`;
	const vaultPref = /^vault:\s*(.+)$/iu.exec(raw);
	if (vaultPref?.[1]) return `vault:${vaultPref[1].trim()}`;
	const urlPref = /^url:\s*(.+)$/iu.exec(raw);
	if (urlPref?.[1]) return `url:${urlPref[1].trim()}`;
	if (/^https?:\/\/\S+$/iu.test(raw)) return `url:${raw}`;
	return raw.toLowerCase();
}

/** Deterministic normalization for PDF/abstract quote matching (Stage 2). */
export function normalizeForQuoteMatch(text: string): string {
	return text
		.normalize("NFKC")
		.replaceAll(/[\u00AD\u200B-\u200D\uFEFF]/gu, "")
		.replaceAll(/([A-Za-z])-[ \t]*\r?\n[ \t]*([A-Za-z])/g, "$1$2")
		.replaceAll(/[\u2018\u2019]/gu, "'")
		.replaceAll(/[\u201C\u201D]/gu, '"')
		.replaceAll(/[\u2013\u2014\u2212]/gu, "-")
		.replaceAll(/\s+/gu, " ")
		.trim()
		.toLowerCase();
}

function hasMinimumQuoteLength(normText: string): boolean {
	const effectiveCount = normText.match(EFFECTIVE_CHAR_RE)?.length ?? 0;
	if (effectiveCount >= MIN_EFFECTIVE_QUOTE_CHARS) return true;
	const cjkCount = normText.match(CJK_CHAR_RE)?.length ?? 0;
	return cjkCount >= MIN_CJK_QUOTE_CHARS;
}

function tokenShingles(normText: string): Set<string> {
	const tokens = normText.split(/[^a-z0-9]+/u).filter(Boolean);
	if (tokens.length === 0) return new Set();
	if (tokens.length < 4) return new Set(tokens);
	const out = new Set<string>(tokens);
	for (let i = 0; i <= tokens.length - 4; i += 1) {
		out.add(tokens.slice(i, i + 4).join(" "));
	}
	return out;
}

export function computeOverlapHint(sourceNorm: string, snippetNorm: string): number {
	if (!sourceNorm || !snippetNorm) return 0;
	const snippetTokens = snippetNorm.split(/[^a-z0-9]+/u).filter(Boolean);
	if (snippetTokens.length === 0) return 0;
	const sourceSet = tokenShingles(sourceNorm);
	let hits = 0;
	for (const tok of snippetTokens) {
		if (sourceSet.has(tok)) hits += 1;
	}
	return Math.round((hits / snippetTokens.length) * 1000) / 1000;
}

function scanCandidates(
	candidates: readonly GroundingTextCandidate[],
	matcher: (sourceText: string) => boolean,
): { readonly matchedSource: CitationMatchedSource; readonly matchedPage?: number } | null {
	for (const cand of candidates) {
		if (cand.pages) {
			for (let idx = 0; idx < cand.pages.length; idx += 1) {
				if (matcher(cand.pages[idx] ?? "")) return { matchedSource: cand.source, matchedPage: idx + 1 };
			}
		}
		if (cand.text && matcher(cand.text)) return { matchedSource: cand.source };
	}
	return null;
}

/** Three-stage deterministic quote verifier (Exact -> Normalized -> Mismatch/Unchecked). */
export function verifySnippetAgainstSources(
	snippet: string,
	candidates: readonly GroundingTextCandidate[],
): GroundingMatchResult {
	const normNeedle = normalizeForQuoteMatch(snippet);
	if (!hasMinimumQuoteLength(normNeedle)) {
		return { validationStatus: "mismatch", overlapHint: 0 };
	}
	if (candidates.length === 0) return { validationStatus: "unchecked" };
	const exactNeedle = snippet.trim();
	const exactHit = scanCandidates(candidates, (src) => src.includes(exactNeedle));
	if (exactHit) return { validationStatus: "verified", ...exactHit };

	const normHit = scanCandidates(candidates, (src) => normalizeForQuoteMatch(src).includes(normNeedle));
	if (normHit) return { validationStatus: "verified_normalized", ...normHit };

	let maxOverlap = 0;
	for (const cand of candidates) {
		const texts = [...(cand.pages ?? []), ...(cand.text ? [cand.text] : [])];
		for (const item of texts) {
			const score = computeOverlapHint(normalizeForQuoteMatch(item), normNeedle);
			if (score > maxOverlap) maxOverlap = score;
		}
	}
	return { validationStatus: "mismatch", overlapHint: maxOverlap };
}

interface CacheRecord {
	readonly text?: string;
	readonly pages?: readonly string[];
	readonly bytes: number;
}

function extractRefIdFromRecord(rec: Record<string, unknown>): string | null {
	for (const [key, prefix] of [
		["doi", "doi:"],
		["pmid", "pmid:"],
		["pmcid", "pmcid:"],
		["url", "url:"],
		["refId", ""],
		["id", "vault:"],
	] as const) {
		const raw = rec[key];
		if (typeof raw === "string" && raw.trim()) {
			const val = raw.trim();
			return normalizeRefId(
				prefix && !val.includes(":") && !val.startsWith("http") ? `${prefix}${val}` : val,
			);
		}
	}
	return null;
}

function collectTextFromRecord(rec: Record<string, unknown>): { text?: string; pages?: string[] } {
	const pages = Array.isArray(rec.pages)
		? rec.pages.filter((p): p is string => typeof p === "string" && p.length > 0)
		: undefined;
	const parts: string[] = [];
	for (const field of ["abstract", "abstractEn", "abstractZh", "text", "content", "fullText"]) {
		if (typeof rec[field] === "string" && rec[field].trim()) parts.push(rec[field]);
	}
	if (Array.isArray(rec.sections)) {
		for (const sec of rec.sections) {
			if (isPlainObject(sec) && typeof sec.text === "string" && sec.text.trim()) parts.push(sec.text);
		}
	}
	return {
		...(parts.length > 0 ? { text: parts.join("\n\n") } : {}),
		...(pages && pages.length > 0 ? { pages } : {}),
	};
}

/** Ring-buffer LRU cache (max 64 papers / 2 MiB) for literature text fetched during this session. */
export class SessionLiteratureCache {
	private readonly entries = new Map<string, CacheRecord>();
	private totalBytes = 0;

	set(refId: string, text?: string, pages?: readonly string[]): void {
		if (!text && (!pages || pages.length === 0)) return;
		const key = normalizeRefId(refId);
		const bytes =
			(text ? Buffer.byteLength(text, "utf8") : 0) +
			(pages ? pages.reduce((sum, p) => sum + Buffer.byteLength(p, "utf8"), 0) : 0);
		if (bytes > MAX_CACHE_BYTES) return;
		const prev = this.entries.get(key);
		if (prev) {
			this.totalBytes -= prev.bytes;
			this.entries.delete(key);
		}
		this.entries.set(key, { ...(text ? { text } : {}), ...(pages ? { pages } : {}), bytes });
		this.totalBytes += bytes;
		while (this.entries.size > MAX_CACHE_ENTRIES || this.totalBytes > MAX_CACHE_BYTES) {
			const oldestKey = this.entries.keys().next().value;
			if (oldestKey === undefined) break;
			const oldest = this.entries.get(oldestKey);
			this.entries.delete(oldestKey);
			if (oldest) this.totalBytes -= oldest.bytes;
		}
	}

	get(refId: string): GroundingTextCandidate | null {
		const key = normalizeRefId(refId);
		const found = this.entries.get(key);
		if (!found) return null;
		this.entries.delete(key);
		this.entries.set(key, found);
		return {
			source: "session_cache",
			...(found.text ? { text: found.text } : {}),
			...(found.pages ? { pages: found.pages } : {}),
		};
	}

	get size(): number {
		return this.entries.size;
	}

	clear(): void {
		this.entries.clear();
		this.totalBytes = 0;
	}

	ingestToolResult(toolName: string, payload: unknown): void {
		if (!LITERATURE_TOOL_NAMES.has(toolName) || !isPlainObject(payload)) return;
		const items: Record<string, unknown>[] = [payload];
		for (const listKey of ["results", "hits", "papers", "items", "documents"]) {
			const list = payload[listKey];
			if (Array.isArray(list)) {
				for (const item of list) if (isPlainObject(item)) items.push(item);
			}
		}
		for (const item of items) {
			const refId = extractRefIdFromRecord(item);
			if (!refId) continue;
			const extracted = collectTextFromRecord(item);
			this.set(refId, extracted.text, extracted.pages);
		}
	}
}

/** Query host Literature Vault read-only bridge via `drone:literature/lookup-text/v1` with safe degradation. */
export async function lookupHostLiteratureText(
	events: EventBusLike | undefined,
	refId: string,
	timeoutMs = DEFAULT_LOOKUP_TIMEOUT_MS,
): Promise<HostLiteratureLookupResult | null> {
	if (!events) return null;
	const replies: unknown[] = [];
	const reply = Object.freeze((value: unknown) => {
		replies.push(value);
	});
	try {
		events.emit(LITERATURE_LOOKUP_TEXT_TOPIC, Object.freeze({ v: 1, refId: normalizeRefId(refId), reply }));
	} catch {
		return null;
	}
	if (replies.length === 0) return null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), timeoutMs);
		timer.unref?.();
	});
	const resolved = await Promise.race([Promise.resolve(replies[0]), timeoutPromise])
		.catch(() => null)
		.finally(() => {
			if (timer !== undefined) clearTimeout(timer);
		});
	if (!isPlainObject(resolved)) return null;
	const abstractText =
		typeof resolved.abstractText === "string" && resolved.abstractText.trim()
			? resolved.abstractText
			: undefined;
	const text = typeof resolved.text === "string" && resolved.text.trim() ? resolved.text : undefined;
	const pages = Array.isArray(resolved.pages)
		? resolved.pages.filter((p): p is string => typeof p === "string")
		: undefined;
	if (!abstractText && !text && (!pages || pages.length === 0)) return null;
	return {
		...(abstractText ? { abstractText } : {}),
		...(text ? { text } : {}),
		...(pages ? { pages } : {}),
	};
}

/** Verify a citation snippet against session LRU cache and host Literature Vault bridge. */
export async function verifyCitationSnippet(options: {
	readonly refId: string;
	readonly snippet: string;
	readonly sessionCache: SessionLiteratureCache;
	readonly events?: EventBusLike;
	readonly now?: string;
}): Promise<FindingCitation> {
	const normalizedRef = normalizeRefId(options.refId);
	const candidates: GroundingTextCandidate[] = [];
	const cached = options.sessionCache.get(normalizedRef);
	if (cached) candidates.push(cached);
	const hostDoc = await lookupHostLiteratureText(options.events, normalizedRef);
	if (hostDoc) {
		if (hostDoc.abstractText || hostDoc.text) {
			candidates.push({
				source: "literature_vault_abstract",
				text: [hostDoc.abstractText, hostDoc.text].filter(Boolean).join("\n\n"),
			});
		}
		if (hostDoc.pages && hostDoc.pages.length > 0) {
			candidates.push({ source: "literature_vault_pdf", pages: hostDoc.pages });
		}
	}
	const match = verifySnippetAgainstSources(options.snippet, candidates);
	return {
		refId: normalizedRef,
		snippet: options.snippet.trim(),
		validationStatus: match.validationStatus,
		...(match.matchedSource ? { matchedSource: match.matchedSource } : {}),
		...(match.matchedPage !== undefined ? { matchedPage: match.matchedPage } : {}),
		...(match.overlapHint !== undefined ? { overlapHint: match.overlapHint } : {}),
		checkedAt: options.now ?? new Date().toISOString(),
	};
}
