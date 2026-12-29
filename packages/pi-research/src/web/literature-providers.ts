import {
	createPreprintSearcher,
	searchArxiv,
	searchEuropePmc,
	searchSemanticScholar,
} from "./literature-extra-providers.js";
import { searchIcite } from "./literature-icite.js";
import { doiPattern } from "./public-index.js";

/**
 * Key-free public literature APIs behind `literature_search` (T769c, T811c). Each
 * provider turns the query into its own request and maps the answer to `LiteratureHit`; only the
 * query, the year range and the limit are sent.
 */

export const DEFAULT_LITERATURE_PROVIDERS = ["openalex", "crossref", "pubmed"] as const;
export const LITERATURE_PROVIDERS = [
	"openalex",
	"crossref",
	"pubmed",
	"europepmc",
	"biorxiv",
	"medrxiv",
	"preprint",
	"arxiv",
	"semanticscholar",
	"icite",
] as const;
export type LiteratureProvider = (typeof LITERATURE_PROVIDERS)[number];

export interface IciteMetrics {
	relativeCitationRatio?: number;
	nihPercentile?: number;
	apt?: number;
	citationCount?: number;
	citationsPerYear?: number;
	expectedCitationsPerYear?: number;
	fieldCitationRate?: number;
	isResearchArticle?: boolean;
	isClinical?: boolean;
	provisional?: boolean;
	human?: number;
	animal?: number;
	molecularCellular?: number;
}

export interface LiteratureHit {
	provider: LiteratureProvider;
	title: string;
	authors: string[];
	year?: number;
	venue?: string;
	doi?: string;
	url?: string;
	pmid?: string;
	pmcid?: string;
	isOpenAccess?: boolean;
	citedByCount?: number;
	influentialCitationCount?: number;
	pubTypes?: string[];
	openAccessPdf?: string;
	abstract?: string;
	publishedDoi?: string;
	preprintVersion?: string;
	preprintVersions?: number;
	icite?: IciteMetrics;
}

export interface LiteratureQuery {
	query: string;
	limit: number;
	from?: number;
	to?: number;
}

/** What one provider answered: the total it reported and the hits it returned. */
export interface ProviderAnswer {
	total: number;
	hits: LiteratureHit[];
}

/** GET a JSON document; the caller owns timeouts and cancellation. */
export type GetJson = (url: URL, headers?: Record<string, string>) => Promise<unknown>;

export interface ProviderClient {
	getJson: GetJson;
	getText: (
		url: URL,
		headers?: Record<string, string>,
	) => Promise<{ text: string; status: number; contentType: string }>;
}

export interface SearcherContext {
	biorxivApiBase: string;
	openalexApiKey?: string;
	ncbiApiKey?: string;
	s2ApiKey?: string;
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.replaceAll(/\s+/gu, " ").trim() : undefined;
const year = (value: unknown): number | undefined => {
	const found = /\b(\d{4})\b/u.exec(String(value ?? ""));
	return found ? Number(found[1]) : undefined;
};
const bareDoi = (value: unknown) => text(value)?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "");
const MAX_AUTHORS = 10;

async function openalex(
	get: GetJson,
	base: string,
	q: LiteratureQuery,
	apiKey?: string,
): Promise<ProviderAnswer> {
	const url = new URL("/works", base);
	url.searchParams.set("search", q.query);
	url.searchParams.set("per-page", String(q.limit));
	url.searchParams.set("select", "id,doi,display_name,publication_year,authorships,primary_location");
	const filters = [
		q.from ? `from_publication_date:${q.from}-01-01` : "",
		q.to ? `to_publication_date:${q.to}-12-31` : "",
	].filter(Boolean);
	if (filters.length) url.searchParams.set("filter", filters.join(","));
	if (apiKey) url.searchParams.set("api_key", apiKey);
	const body = record(await get(url));
	const hits = list(body.results).map((item): LiteratureHit => {
		const work = record(item);
		const location = record(work.primary_location);
		return {
			provider: "openalex",
			title: text(work.display_name) ?? "(untitled)",
			authors: list(work.authorships)
				.flatMap((entry) => text(record(record(entry).author).display_name) ?? [])
				.slice(0, MAX_AUTHORS),
			year: year(work.publication_year),
			venue: text(record(location.source).display_name),
			doi: bareDoi(work.doi),
			url: text(location.landing_page_url) ?? text(work.id),
		};
	});
	return { total: Number(record(body.meta).count ?? hits.length), hits };
}

async function crossref(get: GetJson, base: string, q: LiteratureQuery): Promise<ProviderAnswer> {
	const direct = doiPattern.test(q.query);
	const url = new URL(direct ? `/works/${encodeURIComponent(q.query)}` : "/works", base);
	if (!direct) {
		url.searchParams.set("query", q.query);
		url.searchParams.set("rows", String(q.limit));
		url.searchParams.set("select", "DOI,title,author,issued,container-title,URL,abstract");
		const filters = [q.from ? `from-pub-date:${q.from}` : "", q.to ? `until-pub-date:${q.to}` : ""].filter(
			Boolean,
		);
		if (filters.length) url.searchParams.set("filter", filters.join(","));
	}
	const message = record(record(await get(url)).message);
	const hits = (direct ? (message.DOI ? [message] : []) : list(message.items))
		.slice(0, q.limit)
		.map((item): LiteratureHit => {
			const work = record(item);
			return {
				provider: "crossref",
				title: text(list(work.title)[0]) ?? "(untitled)",
				authors: list(work.author)
					.flatMap(
						(entry) => text([record(entry).given, record(entry).family].filter(Boolean).join(" ")) ?? [],
					)
					.slice(0, MAX_AUTHORS),
				year: year(list(list(record(work.issued)["date-parts"])[0])[0]),
				venue: text(list(work["container-title"])[0]),
				doi: bareDoi(work.DOI),
				abstract: text(work.abstract)
					?.replaceAll(/<[^>]+>/g, "")
					.slice(0, 3000),
				url: text(work.URL),
			};
		});
	return { total: Number(message["total-results"] ?? hits.length), hits };
}

/** PubMed E-utilities: esearch for the PMIDs, then esummary for their records. */
async function pubmed(
	get: GetJson,
	base: string,
	q: LiteratureQuery,
	apiKey?: string,
): Promise<ProviderAnswer> {
	const search = new URL("/entrez/eutils/esearch.fcgi", base);
	for (const [key, value] of [
		["db", "pubmed"],
		["term", q.query],
		["retmode", "json"],
		["retmax", String(q.limit)],
	])
		search.searchParams.set(key, value);
	if (q.from || q.to) {
		search.searchParams.set("datetype", "pdat");
		search.searchParams.set("mindate", String(q.from ?? 1800));
		search.searchParams.set("maxdate", String(q.to ?? 3000));
	}
	if (apiKey) search.searchParams.set("api_key", apiKey);
	const found = record(record(await get(search)).esearchresult);
	const ids = list(found.idlist)
		.flatMap((id) => text(id) ?? [])
		.filter((id) => /^\d+$/.test(id))
		.slice(0, q.limit);
	if (!ids.length) return { total: Number(found.count ?? 0), hits: [] };
	const summary = new URL("/entrez/eutils/esummary.fcgi", base);
	for (const [key, value] of [
		["db", "pubmed"],
		["id", ids.join(",")],
		["retmode", "json"],
	])
		summary.searchParams.set(key, value);
	if (apiKey) summary.searchParams.set("api_key", apiKey);
	const result = record(record(await get(summary)).result);
	const hits = ids.map((pmid): LiteratureHit => {
		const doc = record(result[pmid]);
		const doi = list(doc.articleids).find((entry) => record(entry).idtype === "doi");
		return {
			provider: "pubmed",
			title: text(doc.title) ?? "(untitled)",
			authors: list(doc.authors)
				.flatMap((entry) => text(record(entry).name) ?? [])
				.slice(0, MAX_AUTHORS),
			year: year(doc.pubdate),
			venue: text(doc.fulljournalname) ?? text(doc.source),
			doi: bareDoi(record(doi).value),
			url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
			pmid,
		};
	});
	return { total: Number(found.count ?? hits.length), hits };
}

/** Public endpoints; tests point them at a loopback stand-in or mock fetch. */
export const BIORXIV_API_ENDPOINT = "https://api.biorxiv.org";

export const LITERATURE_ENDPOINTS: Readonly<Record<LiteratureProvider, string>> = Object.freeze({
	openalex: "https://api.openalex.org",
	crossref: "https://api.crossref.org",
	pubmed: "https://eutils.ncbi.nlm.nih.gov",
	europepmc: "https://www.ebi.ac.uk",
	biorxiv: "https://www.ebi.ac.uk",
	medrxiv: "https://www.ebi.ac.uk",
	preprint: "https://www.ebi.ac.uk",
	arxiv: "https://export.arxiv.org",
	semanticscholar: "https://api.semanticscholar.org",
	icite: "https://icite.od.nih.gov",
});

type ProviderSearcher = (
	client: ProviderClient,
	base: string,
	q: LiteratureQuery,
	ctx: SearcherContext,
) => Promise<ProviderAnswer>;

const biorxiv = createPreprintSearcher("biorxiv");
const medrxiv = createPreprintSearcher("medrxiv");
const preprint = createPreprintSearcher("preprint");

export const SEARCHERS: Readonly<Record<LiteratureProvider, ProviderSearcher>> = Object.freeze({
	openalex: (client, base, q, ctx) => openalex(client.getJson, base, q, ctx.openalexApiKey),
	crossref: (client, base, q) => crossref(client.getJson, base, q),
	pubmed: (client, base, q, ctx) => pubmed(client.getJson, base, q, ctx.ncbiApiKey),
	europepmc: (client, base, q) => searchEuropePmc(client, base, q),
	biorxiv: (client, base, q, ctx) => biorxiv(client, base, q, ctx.biorxivApiBase),
	medrxiv: (client, base, q, ctx) => medrxiv(client, base, q, ctx.biorxivApiBase),
	preprint: (client, base, q, ctx) => preprint(client, base, q, ctx.biorxivApiBase),
	arxiv: (client, base, q) => searchArxiv(client, base, q),
	semanticscholar: (client, base, q, ctx) => searchSemanticScholar(client, base, q, ctx.s2ApiKey),
	icite: (client, base, q) => searchIcite(client, base, q),
});
