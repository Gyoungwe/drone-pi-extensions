import type {
	LiteratureHit,
	LiteratureProvider,
	LiteratureQuery,
	ProviderAnswer,
	ProviderClient,
} from "./literature-providers.js";
import {
	asList,
	asRecord,
	cleanText,
	decodeXmlEntities,
	type HttpResponseError,
	normalizeBareDoi,
	normalizeNumericPmid,
	normalizePmcId,
	parseYear,
} from "./public-http.js";

/**
 * Additional key-free public literature providers behind `literature_search` (T811c):
 * Europe PMC, bioRxiv/medRxiv preprints (via Europe PMC `SRC:PPR` + `api.biorxiv.org` DOI details),
 * arXiv Atom API, Semantic Scholar Graph API, and NIH iCite citation metrics.
 */

const MAX_AUTHORS = 10;
const PREPRINT_DOI_RE = /^10\.(?:1101|64898)\/\S+$/iu;

function yearClause(q: LiteratureQuery): string {
	if (!q.from && !q.to) return "";
	return ` AND PUB_YEAR:[${q.from ?? 1800} TO ${q.to ?? 3000}]`;
}

function splitAuthorString(raw: unknown): string[] {
	const value = cleanText(raw);
	if (!value) return [];
	return value
		.split(/,\s+|;\s+/u)
		.map((item) => item.replace(/\.$/u, "").trim())
		.filter(Boolean)
		.slice(0, MAX_AUTHORS);
}

function mapEuropePmcHit(item: unknown, provider: LiteratureProvider): LiteratureHit {
	const doc = asRecord(item);
	const journal = asRecord(asRecord(doc.journalInfo).journal);
	const book = asRecord(doc.bookOrReportDetails);
	const pmid = normalizeNumericPmid(doc.pmid);
	const pmcid = normalizePmcId(doc.pmcid);
	const doi = normalizeBareDoi(doc.doi);
	const pubTypes = asList(asRecord(doc.pubTypeList).pubType).flatMap((v) => cleanText(v) ?? []);
	const fullTextUrls = asList(asRecord(doc.fullTextUrlList).fullTextUrl);
	const pdfUrl = fullTextUrls
		.map((entry) => asRecord(entry))
		.find((entry) => cleanText(entry.documentStyle)?.toLowerCase() === "pdf");
	const cited = typeof doc.citedByCount === "number" ? doc.citedByCount : undefined;
	const url =
		(pmcid ? `https://europepmc.org/article/PMC/${pmcid}` : undefined) ??
		(pmid ? `https://europepmc.org/article/MED/${pmid}` : undefined) ??
		(doi ? `https://doi.org/${doi}` : undefined);
	return {
		provider,
		title: cleanText(doc.title) ?? "(untitled)",
		authors: splitAuthorString(doc.authorString),
		year: parseYear(doc.pubYear ?? doc.firstPublicationDate),
		venue: cleanText(journal.title) ?? cleanText(journal.medlineAbbreviation) ?? cleanText(book.publisher),
		doi,
		url,
		pmid,
		pmcid,
		isOpenAccess: doc.isOpenAccess === "Y" ? true : doc.isOpenAccess === "N" ? false : undefined,
		citedByCount: cited,
		pubTypes: pubTypes.length ? pubTypes : undefined,
		openAccessPdf: cleanText(pdfUrl?.url),
	};
}

export async function searchEuropePmc(
	client: ProviderClient,
	base: string,
	q: LiteratureQuery,
	provider: LiteratureProvider = "europepmc",
	queryOverride?: string,
): Promise<ProviderAnswer> {
	const url = new URL("/europepmc/webservices/rest/search", base);
	url.searchParams.set("query", `${queryOverride ?? q.query}${yearClause(q)}`);
	url.searchParams.set("resultType", "core");
	url.searchParams.set("pageSize", String(q.limit));
	url.searchParams.set("format", "json");
	const body = asRecord(await client.getJson(url));
	const hits = asList(asRecord(body.resultList).result).map((item) => mapEuropePmcHit(item, provider));
	return { total: Number(body.hitCount ?? hits.length), hits };
}

async function fetchBiorxivDoiDetail(
	client: ProviderClient,
	biorxivBase: string,
	server: "biorxiv" | "medrxiv",
	doi: string,
): Promise<LiteratureHit | undefined> {
	const segments = doi.split("/");
	if (segments.some((seg) => !seg || seg === "." || seg === "..")) return undefined;
	const encodedDoi = segments.map((seg) => encodeURIComponent(seg)).join("/");
	const url = new URL(`/details/${server}/${encodedDoi}/na/json`, biorxivBase);
	const body = asRecord(await client.getJson(url));
	const collection = asList(body.collection).map((entry) => asRecord(entry));
	if (!collection.length) return undefined;
	const latest = collection.at(-1) ?? {};
	const published = normalizeBareDoi(latest.published);
	const version = cleanText(latest.version);
	return {
		provider: server,
		title: cleanText(latest.title) ?? "(untitled)",
		authors: splitAuthorString(latest.authors),
		year: parseYear(latest.date),
		venue: cleanText(latest.category) ? `${server} (${cleanText(latest.category)})` : server,
		doi: normalizeBareDoi(latest.doi) ?? doi,
		url: `https://doi.org/${doi}`,
		isOpenAccess: true,
		abstract: cleanText(latest.abstract),
		publishedDoi: published,
		preprintVersion: version,
		preprintVersions: collection.length,
	};
}

async function searchPreprintServer(
	client: ProviderClient,
	europePmcBase: string,
	biorxivBase: string,
	q: LiteratureQuery,
	provider: "biorxiv" | "medrxiv" | "preprint",
): Promise<ProviderAnswer> {
	const doi = normalizeBareDoi(q.query);
	const isPreprintDoi = Boolean(doi && PREPRINT_DOI_RE.test(doi));
	const publisherFilter =
		provider === "biorxiv"
			? 'PUBLISHER:"bioRxiv"'
			: provider === "medrxiv"
				? 'PUBLISHER:"medRxiv"'
				: '(PUBLISHER:"bioRxiv" OR PUBLISHER:"medRxiv")';
	const epmcQuery = isPreprintDoi
		? `SRC:PPR AND DOI:"${doi}"`
		: `SRC:PPR AND ${publisherFilter} AND (${q.query})`;
	const epmc = await searchEuropePmc(client, europePmcBase, q, provider, epmcQuery);
	if (!isPreprintDoi || !doi) return epmc;
	const servers: ("biorxiv" | "medrxiv")[] =
		provider === "medrxiv" ? ["medrxiv"] : provider === "biorxiv" ? ["biorxiv"] : ["biorxiv", "medrxiv"];
	let detail: LiteratureHit | undefined;
	for (const server of servers) {
		try {
			detail = await fetchBiorxivDoiDetail(client, biorxivBase, server, doi);
			if (detail) break;
		} catch {
			// Fall back to Europe PMC hit if biorxiv details API is unavailable for this server.
		}
	}
	if (!detail) return epmc;
	const merged: LiteratureHit = {
		...epmc.hits[0],
		...detail,
		provider,
		pmcid: epmc.hits[0]?.pmcid,
		pmid: epmc.hits[0]?.pmid,
		citedByCount: epmc.hits[0]?.citedByCount,
	};
	return { total: Math.max(epmc.total, 1), hits: [merged, ...epmc.hits.slice(1)] };
}

export function createPreprintSearcher(provider: "biorxiv" | "medrxiv" | "preprint") {
	return (
		client: ProviderClient,
		base: string,
		q: LiteratureQuery,
		biorxivBase: string,
	): Promise<ProviderAnswer> => searchPreprintServer(client, base, biorxivBase, q, provider);
}

function xmlTagText(xml: string, tag: string): string | undefined {
	const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "iu").exec(xml);
	if (!match?.[1]) return undefined;
	const plain = decodeXmlEntities(match[1].replaceAll(/<[^>]+>/gu, " "));
	return cleanText(plain);
}

function parseArxivEntry(entryXml: string): LiteratureHit {
	const idUrl = xmlTagText(entryXml, "id");
	const authors = [
		...entryXml.matchAll(/<author\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/giu),
	]
		.flatMap((m) => (m[1] ? (cleanText(decodeXmlEntities(m[1])) ?? []) : []))
		.slice(0, MAX_AUTHORS);
	const pdfLink =
		/<link\b[^>]*\btitle=["']pdf["'][^>]*\bhref=["']([^"']+)["'][^>]*\/?>/iu.exec(entryXml)?.[1] ??
		/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\btitle=["']pdf["'][^>]*\/?>/iu.exec(entryXml)?.[1];
	const primaryCat = /<arxiv:primary_category\b[^>]*\bterm=["']([^"']+)["']/iu.exec(entryXml)?.[1];
	return {
		provider: "arxiv",
		title: xmlTagText(entryXml, "title") ?? "(untitled)",
		authors,
		year: parseYear(xmlTagText(entryXml, "published")),
		venue: primaryCat ? `arXiv:${primaryCat}` : "arXiv",
		doi: normalizeBareDoi(xmlTagText(entryXml, "arxiv:doi")),
		url: idUrl,
		isOpenAccess: true,
		openAccessPdf: pdfLink ? decodeXmlEntities(pdfLink) : undefined,
		abstract: xmlTagText(entryXml, "summary"),
	};
}

export async function searchArxiv(
	client: ProviderClient,
	base: string,
	q: LiteratureQuery,
): Promise<ProviderAnswer> {
	const url = new URL("/api/query", base);
	url.searchParams.set("search_query", `all:${q.query}`);
	url.searchParams.set("max_results", String(q.limit));
	const { text } = await client.getText(url, { accept: "application/atom+xml, application/xml" });
	const totalText = xmlTagText(text, "opensearch:totalResults");
	const entries = [...text.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/giu)].map((m) =>
		parseArxivEntry(m[1] ?? ""),
	);
	const hits = entries.filter((hit) => {
		if (q.from && hit.year && hit.year < q.from) return false;
		if (q.to && hit.year && hit.year > q.to) return false;
		return true;
	});
	return { total: totalText ? Number(totalText) : hits.length, hits };
}

export async function searchSemanticScholar(
	client: ProviderClient,
	base: string,
	q: LiteratureQuery,
	apiKey?: string,
): Promise<ProviderAnswer> {
	const url = new URL("/graph/v1/paper/search", base);
	url.searchParams.set("query", q.query);
	url.searchParams.set("limit", String(q.limit));
	url.searchParams.set(
		"fields",
		"paperId,externalIds,title,authors,year,venue,citationCount,influentialCitationCount,isOpenAccess,openAccessPdf,abstract",
	);
	if (q.from || q.to) url.searchParams.set("year", `${q.from ?? ""}-${q.to ?? ""}`);
	const headers = apiKey ? { "x-api-key": apiKey } : undefined;
	let body: Record<string, unknown>;
	try {
		body = asRecord(await client.getJson(url, headers));
	} catch (error) {
		if ((error as HttpResponseError)?.status === 429)
			throw new Error("HTTP 429 rate limited by Semantic Scholar (set S2_API_KEY for higher quota)");
		throw error;
	}
	const hits = asList(body.data).map((item): LiteratureHit => {
		const paper = asRecord(item);
		const ext = asRecord(paper.externalIds);
		const paperId = cleanText(paper.paperId);
		return {
			provider: "semanticscholar",
			title: cleanText(paper.title) ?? "(untitled)",
			authors: asList(paper.authors)
				.flatMap((entry) => cleanText(asRecord(entry).name) ?? [])
				.slice(0, MAX_AUTHORS),
			year: parseYear(paper.year),
			venue: cleanText(paper.venue),
			doi: normalizeBareDoi(ext.DOI),
			pmid: normalizeNumericPmid(ext.PubMed),
			pmcid: normalizePmcId(ext.PubMedCentral),
			url: paperId ? `https://www.semanticscholar.org/paper/${paperId}` : undefined,
			citedByCount: typeof paper.citationCount === "number" ? paper.citationCount : undefined,
			influentialCitationCount:
				typeof paper.influentialCitationCount === "number" ? paper.influentialCitationCount : undefined,
			isOpenAccess: typeof paper.isOpenAccess === "boolean" ? paper.isOpenAccess : undefined,
			openAccessPdf: cleanText(asRecord(paper.openAccessPdf).url),
			abstract: cleanText(paper.abstract),
		};
	});
	return { total: Number(body.total ?? hits.length), hits };
}
