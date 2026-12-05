import {
	asList,
	asRecord,
	cleanText,
	normalizeBareDoi,
	normalizeNumericPmid,
	parseYear,
} from "./public-http.js";

/**
 * Source parsers and metadata discrepancy checks for `citation_verify` (T811c).
 */

export type CitationVerdict =
	| "VERIFIED"
	| "RETRACTED"
	| "CONCERN"
	| "CORRECTED"
	| "MISMATCH"
	| "NOT_FOUND"
	| "UNVERIFIED";

export interface CitationInput {
	doi?: string;
	pmid?: string;
	title?: string;
	firstAuthor?: string;
	year?: number;
	volume?: string;
	issue?: string;
	pages?: string;
}

export interface CitationNotice {
	kind: "retraction" | "concern" | "correction";
	source: string;
	type: string;
	doi?: string;
	pmid?: string;
	label?: string;
	date?: string;
	reference?: string;
}

export interface CanonicalMetadata {
	doi?: string;
	pmid?: string;
	title?: string;
	firstAuthor?: string;
	year?: number;
	volume?: string;
	issue?: string;
	pages?: string;
}

export function classifyNoticeType(rawType: string): "retraction" | "concern" | "correction" | undefined {
	const t = rawType.toLowerCase();
	if (t.includes("retract")) return "retraction";
	if (t.includes("concern")) return "concern";
	if (t.includes("errat") || t.includes("correct") || t.includes("corrigend")) return "correction";
	return undefined;
}

function datePartsToIso(raw: unknown): string | undefined {
	const parts = asList(asList(asRecord(raw)["date-parts"])[0]).map(Number);
	if (!parts.length || !Number.isFinite(parts[0])) return undefined;
	return parts.map((n, i) => (i === 0 ? String(n) : String(n).padStart(2, "0"))).join("-");
}

export function parseCrossrefWork(
	data: unknown,
	doi: string,
): { meta: CanonicalMetadata; notices: CitationNotice[] } {
	const msg = asRecord(asRecord(data).message);
	const author0 = asRecord(asList(msg.author)[0]);
	const issuedYear =
		parseYear(asList(asList(asRecord(msg.issued)["date-parts"])[0])[0]) ??
		parseYear(asList(asList(asRecord(msg["published-print"])["date-parts"])[0])[0]) ??
		parseYear(asList(asList(asRecord(msg["published-online"])["date-parts"])[0])[0]);
	const meta: CanonicalMetadata = {
		doi: normalizeBareDoi(msg.DOI) ?? doi,
		title: cleanText(asList(msg.title)[0]),
		firstAuthor: cleanText(author0.family) ?? cleanText(author0.name),
		year: issuedYear,
		volume: cleanText(msg.volume),
		issue: cleanText(msg.issue),
		pages: cleanText(msg.page),
	};
	const notices: CitationNotice[] = [];
	for (const key of ["updated-by", "update-to"] as const) {
		for (const item of asList(msg[key])) {
			const entry = asRecord(item);
			const type = cleanText(entry.type) ?? "";
			const kind = classifyNoticeType(type);
			if (!kind) continue;
			notices.push({
				kind,
				source: cleanText(entry.source) ?? `crossref:${key}`,
				type,
				doi: normalizeBareDoi(entry.DOI),
				label: cleanText(entry.label),
				date: datePartsToIso(entry.updated),
			});
		}
	}
	for (const item of asList(asRecord(msg.relation)["is-retracted-by"])) {
		const entry = asRecord(item);
		notices.push({
			kind: "retraction",
			source: "crossref:relation",
			type: "is-retracted-by",
			doi: normalizeBareDoi(entry.id),
		});
	}
	return { meta, notices };
}

export function parseOpenAlexWork(data: unknown): { meta: CanonicalMetadata; notices: CitationNotice[] } {
	const work = asRecord(data);
	const biblio = asRecord(work.biblio);
	const firstAuthor = cleanText(asRecord(asRecord(asList(work.authorships)[0]).author).display_name);
	const firstPage = cleanText(biblio.first_page);
	const lastPage = cleanText(biblio.last_page);
	const pages = firstPage && lastPage && firstPage !== lastPage ? `${firstPage}-${lastPage}` : firstPage;
	const meta: CanonicalMetadata = {
		doi: normalizeBareDoi(work.doi),
		title: cleanText(work.title),
		firstAuthor,
		year: parseYear(work.publication_year),
		volume: cleanText(biblio.volume),
		issue: cleanText(biblio.issue),
		pages,
	};
	const notices: CitationNotice[] =
		work.is_retracted === true ? [{ kind: "retraction", source: "openalex", type: "is_retracted" }] : [];
	return { meta, notices };
}

export function parseEuropePmcWork(data: unknown): {
	found: boolean;
	meta: CanonicalMetadata;
	notices: CitationNotice[];
} {
	const doc = asRecord(asList(asRecord(asRecord(data).resultList).result)[0]);
	if (!Object.keys(doc).length) return { found: false, meta: {}, notices: [] };
	const journalInfo = asRecord(doc.journalInfo);
	const firstAuthor = cleanText(doc.authorString)
		?.split(/,\s+|;\s+/u)[0]
		?.trim();
	const meta: CanonicalMetadata = {
		doi: normalizeBareDoi(doc.doi),
		pmid: normalizeNumericPmid(doc.pmid),
		title: cleanText(doc.title),
		firstAuthor,
		year: parseYear(doc.pubYear),
		volume: cleanText(journalInfo.volume),
		issue: cleanText(journalInfo.issue),
		pages: cleanText(doc.pageInfo),
	};
	const notices: CitationNotice[] = [];
	for (const rawType of asList(asRecord(doc.pubTypeList).pubType)) {
		const pubType = cleanText(rawType) ?? "";
		const kind = classifyNoticeType(pubType);
		if (kind) notices.push({ kind, source: "europepmc:pubType", type: pubType });
	}
	for (const rawEntry of asList(asRecord(doc.commentCorrectionList).commentCorrection)) {
		const entry = asRecord(rawEntry);
		const type = cleanText(entry.type) ?? "";
		const kind = classifyNoticeType(type);
		if (!kind) continue;
		notices.push({
			kind,
			source: "europepmc:commentCorrection",
			type,
			pmid: normalizeNumericPmid(entry.id),
			reference: cleanText(entry.reference),
		});
	}
	return { found: true, meta, notices };
}

function tokenizeWords(value: string): Set<string> {
	return new Set(
		value
			.toLowerCase()
			.normalize("NFKD")
			.replaceAll(/[\u0300-\u036f]/gu, "")
			.replaceAll(/[^a-z0-9]+/gu, " ")
			.trim()
			.split(/\s+/u)
			.filter((w) => w.length >= 2),
	);
}

function titleOverlap(claimed: string, canonical: string): number {
	const a = tokenizeWords(claimed);
	const b = tokenizeWords(canonical);
	if (!a.size || !b.size) return 1;
	let shared = 0;
	for (const word of a) if (b.has(word)) shared++;
	return shared / Math.min(a.size, b.size);
}

function authorMatches(claimed: string, canonical: string): boolean {
	const aTokens = tokenizeWords(claimed);
	const bTokens = tokenizeWords(canonical);
	for (const token of aTokens) if (bTokens.has(token)) return true;
	return false;
}

function normalizePages(value: string): string {
	return value.replaceAll(/[–—−]/gu, "-").replaceAll(/\s+/gu, "").toLowerCase();
}

export function computeMismatches(input: CitationInput, canonical: CanonicalMetadata): string[] {
	const mismatches: string[] = [];
	if (input.title && canonical.title && titleOverlap(input.title, canonical.title) < 0.6)
		mismatches.push(`title: claimed "${input.title}", canonical "${canonical.title}"`);
	if (input.firstAuthor && canonical.firstAuthor && !authorMatches(input.firstAuthor, canonical.firstAuthor))
		mismatches.push(`firstAuthor: claimed "${input.firstAuthor}", canonical "${canonical.firstAuthor}"`);
	if (input.year !== undefined && canonical.year !== undefined && input.year !== canonical.year)
		mismatches.push(`year: claimed ${input.year}, canonical ${canonical.year}`);
	if (
		input.volume &&
		canonical.volume &&
		input.volume.trim().toLowerCase() !== canonical.volume.trim().toLowerCase()
	)
		mismatches.push(`volume: claimed "${input.volume}", canonical "${canonical.volume}"`);
	if (
		input.issue &&
		canonical.issue &&
		input.issue.trim().toLowerCase() !== canonical.issue.trim().toLowerCase()
	)
		mismatches.push(`issue: claimed "${input.issue}", canonical "${canonical.issue}"`);
	if (input.pages && canonical.pages && normalizePages(input.pages) !== normalizePages(canonical.pages))
		mismatches.push(`pages: claimed "${input.pages}", canonical "${canonical.pages}"`);
	return mismatches;
}

export function mergeMetadata(...layers: CanonicalMetadata[]): CanonicalMetadata {
	const merged: CanonicalMetadata = {};
	for (const layer of layers) {
		if (!merged.doi && layer.doi) merged.doi = layer.doi;
		if (!merged.pmid && layer.pmid) merged.pmid = layer.pmid;
		if (!merged.title && layer.title) merged.title = layer.title;
		if (!merged.firstAuthor && layer.firstAuthor) merged.firstAuthor = layer.firstAuthor;
		if (merged.year === undefined && layer.year !== undefined) merged.year = layer.year;
		if (!merged.volume && layer.volume) merged.volume = layer.volume;
		if (!merged.issue && layer.issue) merged.issue = layer.issue;
		if (!merged.pages && layer.pages) merged.pages = layer.pages;
	}
	return merged;
}
