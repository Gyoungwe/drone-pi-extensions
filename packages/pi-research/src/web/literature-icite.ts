import type {
	IciteMetrics,
	LiteratureHit,
	LiteratureQuery,
	ProviderAnswer,
	ProviderClient,
} from "./literature-providers.js";
import {
	asList,
	asRecord,
	cleanText,
	normalizeBareDoi,
	normalizeNumericPmid,
	parseYear,
} from "./public-http.js";

/**
 * NIH iCite citation impact metrics (`source: "icite"` and `enrichIcite: true`) for `literature_search` (T811c).
 */

function mapIciteMetrics(doc: Record<string, unknown>): IciteMetrics {
	const num = (v: unknown): number | undefined =>
		typeof v === "number" && Number.isFinite(v) ? v : undefined;
	const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
	return {
		relativeCitationRatio: num(doc.relative_citation_ratio),
		nihPercentile: num(doc.nih_percentile),
		apt: num(doc.apt),
		citationCount: num(doc.citation_count),
		citationsPerYear: num(doc.citations_per_year),
		expectedCitationsPerYear: num(doc.expected_citations_per_year),
		fieldCitationRate: num(doc.field_citation_rate),
		isResearchArticle: bool(doc.is_research_article),
		isClinical: bool(doc.is_clinical),
		provisional: bool(doc.provisional),
		human: num(doc.human),
		animal: num(doc.animal),
		molecularCellular: num(doc.molecular_cellular),
	};
}

export async function fetchIciteMetrics(
	client: ProviderClient,
	base: string,
	pmids: readonly string[],
): Promise<Map<string, { metrics: IciteMetrics; doc: Record<string, unknown> }>> {
	const unique = [...new Set(pmids.flatMap((id) => normalizeNumericPmid(id) ?? []))];
	if (!unique.length) return new Map();
	const url = new URL("/api/pubs", base);
	url.searchParams.set("pmids", unique.join(","));
	const body = asRecord(await client.getJson(url));
	const result = new Map<string, { metrics: IciteMetrics; doc: Record<string, unknown> }>();
	for (const item of asList(body.data)) {
		const doc = asRecord(item);
		const pmid = normalizeNumericPmid(String(doc.pmid ?? ""));
		if (pmid) result.set(pmid, { metrics: mapIciteMetrics(doc), doc });
	}
	return result;
}

export async function searchIcite(
	client: ProviderClient,
	base: string,
	q: LiteratureQuery,
): Promise<ProviderAnswer> {
	const pmids = [...new Set((q.query.match(/\b\d{5,10}\b/gu) ?? []).slice(0, q.limit))];
	if (!pmids.length) throw new Error("icite: provide one or more numeric PMIDs in query");
	const records = await fetchIciteMetrics(client, base, pmids);
	const hits: LiteratureHit[] = [];
	for (const [pmid, { metrics, doc }] of records) {
		hits.push({
			provider: "icite",
			title: cleanText(doc.title) ?? "(untitled)",
			authors: [],
			year: parseYear(doc.year),
			venue: cleanText(doc.journal),
			doi: normalizeBareDoi(doc.doi),
			pmid,
			url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
			citedByCount: metrics.citationCount,
			icite: metrics,
		});
	}
	return { total: hits.length, hits };
}
