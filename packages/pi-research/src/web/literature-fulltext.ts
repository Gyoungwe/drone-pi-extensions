import { versionedResult, WEB_READ } from "../tool-meta.js";
import {
	type FulltextOutlineEntry,
	type FulltextSection,
	parseJatsArticle,
	sectionMatchesQuery,
} from "./jats-xml.js";
import {
	type AssertUrl,
	asList,
	asRecord,
	cleanText,
	createPublicHttpClient,
	DEFAULT_HTTP_TIMEOUT_MS,
	type HttpResponseError,
	normalizeBareDoi,
	normalizeNumericPmid,
	normalizePmcId,
	type PublicHttpClient,
} from "./public-http.js";

/**
 * `literature_fulltext` (T811c): legal Open Access full-text cascade and section-level JATS XML
 * reader via Europe PMC (`/{pmcid}/fullTextXML`, without `/PMC/` prefix) with Unpaywall metadata
 * fallback. Pure read-only tool; all outbound URLs pass the SSRF guard.
 */

export type { FulltextOutlineEntry, FulltextSection } from "./jats-xml.js";
export { parseJatsArticle } from "./jats-xml.js";

const DEFAULT_MAX_CHARS = 18_000;
const MAX_MAX_CHARS = 100_000;
const MIN_MAX_CHARS = 1_000;

export interface FulltextEndpoints {
	europepmc: string;
	unpaywall: string;
}

export const FULLTEXT_ENDPOINTS: Readonly<FulltextEndpoints> = Object.freeze({
	europepmc: "https://www.ebi.ac.uk",
	unpaywall: "https://api.unpaywall.org",
});

export interface LiteratureFulltextParams {
	pmcid?: string;
	pmid?: string;
	doi?: string;
	sections?: string[];
	maxChars?: number;
}

export interface OaLocation {
	url: string;
	pdfUrl?: string;
	landingPageUrl?: string;
	documentStyle?: string;
	license?: string;
	hostType?: string;
	version?: string;
	source: "europepmc" | "unpaywall";
}

export interface LiteratureFulltextPorts {
	fetch: typeof fetch;
	endpoints?: Partial<typeof FULLTEXT_ENDPOINTS>;
	contactEmail?: string;
	assertUrl?: AssertUrl;
	maxResponseBytes?: number;
}

const defaultPorts: LiteratureFulltextPorts = { fetch, endpoints: FULLTEXT_ENDPOINTS };

async function resolveViaEuropePmc(
	client: PublicHttpClient,
	base: string,
	doi?: string,
	pmid?: string,
): Promise<{
	pmcid?: string;
	pmid?: string;
	doi?: string;
	title?: string;
	isOpenAccess?: boolean;
	oaUrls: OaLocation[];
}> {
	const url = new URL("/europepmc/webservices/rest/search", base);
	url.searchParams.set("query", doi ? `DOI:"${doi}"` : `EXT_ID:${pmid}`);
	url.searchParams.set("resultType", "core");
	url.searchParams.set("pageSize", "1");
	url.searchParams.set("format", "json");
	const body = asRecord(await client.getJson(url));
	const doc = asRecord(asList(asRecord(body.resultList).result)[0]);
	const oaUrls: OaLocation[] = asList(asRecord(doc.fullTextUrlList).fullTextUrl)
		.map((entry) => asRecord(entry))
		.flatMap((entry) => {
			const href = cleanText(entry.url);
			if (!href) return [];
			const style = cleanText(entry.documentStyle);
			return [
				{
					url: href,
					...(style?.toLowerCase() === "pdf" ? { pdfUrl: href } : {}),
					...(style ? { documentStyle: style } : {}),
					source: "europepmc" as const,
				},
			];
		});
	return {
		pmcid: normalizePmcId(doc.pmcid),
		pmid: normalizeNumericPmid(doc.pmid) ?? pmid,
		doi: normalizeBareDoi(doc.doi) ?? doi,
		title: cleanText(doc.title),
		isOpenAccess: doc.isOpenAccess === "Y" ? true : doc.isOpenAccess === "N" ? false : undefined,
		oaUrls,
	};
}

async function fetchUnpaywallMetadata(
	client: PublicHttpClient,
	base: string,
	doi: string,
	email: string,
): Promise<{
	isOpenAccess?: boolean;
	oaStatus?: string;
	bestOaLocation?: OaLocation;
	locations: OaLocation[];
}> {
	const url = new URL(`/v2/${encodeURIComponent(doi)}`, base);
	url.searchParams.set("email", email);
	const { status, data } = await client.getJsonOrNull(url);
	if (status === 404 || !data) return { locations: [] };
	const body = asRecord(data);
	const mapLoc = (raw: unknown): OaLocation | undefined => {
		const loc = asRecord(raw);
		const href = cleanText(loc.url) ?? cleanText(loc.url_for_pdf) ?? cleanText(loc.url_for_landing_page);
		if (!href) return undefined;
		return {
			url: href,
			pdfUrl: cleanText(loc.url_for_pdf),
			landingPageUrl: cleanText(loc.url_for_landing_page),
			license: cleanText(loc.license),
			hostType: cleanText(loc.host_type),
			version: cleanText(loc.version),
			source: "unpaywall",
		};
	};
	const bestOaLocation = mapLoc(body.best_oa_location);
	const locations = asList(body.oa_locations).flatMap((item) => {
		const mapped = mapLoc(item);
		return mapped ? [mapped] : [];
	});
	return {
		isOpenAccess: typeof body.is_oa === "boolean" ? body.is_oa : undefined,
		oaStatus: cleanText(body.oa_status),
		bestOaLocation,
		locations,
	};
}

function assembleSections(selected: FulltextSection[], maxChars: number) {
	const combined = selected.map((sec) => `## ${sec.title}\n\n${sec.text}`).join("\n\n");
	const totalChars = combined.length;
	const truncated = totalChars > maxChars;
	const text = truncated
		? `${combined.slice(0, maxChars)}\n\n[truncated: ${maxChars} of ${totalChars} characters]`
		: combined;
	return { text, totalChars, returnedChars: text.length, truncated };
}

function validateIds(params: LiteratureFulltextParams) {
	const pmcid = params.pmcid ? normalizePmcId(params.pmcid) : undefined;
	const pmid = params.pmid ? normalizeNumericPmid(params.pmid) : undefined;
	const doi = params.doi ? normalizeBareDoi(params.doi) : undefined;
	if (params.pmcid && !pmcid) throw new Error(`literature_fulltext: invalid pmcid "${params.pmcid}"`);
	if (params.pmid && !pmid) throw new Error(`literature_fulltext: invalid pmid "${params.pmid}"`);
	if (params.doi && !doi) throw new Error(`literature_fulltext: invalid doi "${params.doi}"`);
	if (!pmcid && !pmid && !doi)
		throw new Error("literature_fulltext: provide at least one of pmcid, pmid, or doi");
	const maxChars = Math.min(
		MAX_MAX_CHARS,
		Math.max(MIN_MAX_CHARS, Math.floor(params.maxChars ?? DEFAULT_MAX_CHARS)),
	);
	return { pmcid, pmid, doi, maxChars };
}

async function tryEuropePmcXml(
	client: PublicHttpClient,
	europepmcBase: string,
	resolved: Awaited<ReturnType<typeof resolveViaEuropePmc>>,
	sections: string[] | undefined,
	maxChars: number,
	signal: AbortSignal | undefined,
) {
	if (!resolved.pmcid) return undefined;
	// Europe PMC requires `/{pmcid}/fullTextXML` WITHOUT `/PMC/` prefix (returns 404 with `/PMC/`).
	const xmlUrl = new URL(`/europepmc/webservices/rest/${resolved.pmcid}/fullTextXML`, europepmcBase);
	try {
		const { text: xml } = await client.getText(xmlUrl);
		if (!/<article\b/iu.test(xml)) return undefined;
		const parsed = parseJatsArticle(xml);
		const outline: FulltextOutlineEntry[] = parsed.sections.map(({ index, title, secType, charCount }) => ({
			index,
			title,
			...(secType ? { secType } : {}),
			charCount,
		}));
		const requested = sections?.map((s) => s.trim()).filter(Boolean) ?? [];
		const selected = requested.length
			? parsed.sections.filter((sec) => requested.some((req) => sectionMatchesQuery(sec, req)))
			: parsed.sections;
		return versionedResult({
			status: "fulltext" as const,
			source: "europepmc_jats_xml" as const,
			pmcid: resolved.pmcid,
			pmid: resolved.pmid,
			doi: resolved.doi,
			title: parsed.title ?? resolved.title,
			journal: parsed.journal,
			xmlUrl: xmlUrl.href,
			outline,
			requestedSections: requested.length ? requested : undefined,
			matchedSections: selected.map((s) => s.title),
			...assembleSections(selected, maxChars),
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		if ((error as HttpResponseError)?.status !== 404) throw error;
		return undefined;
	}
}

export async function literatureFulltext(
	params: LiteratureFulltextParams,
	signal?: AbortSignal,
	ports: LiteratureFulltextPorts = defaultPorts,
) {
	const { pmcid, pmid, doi, maxChars } = validateIds(params);
	const endpoints = { ...FULLTEXT_ENDPOINTS, ...ports.endpoints };
	const client = createPublicHttpClient(
		{
			fetch: ports.fetch,
			assertUrl: ports.assertUrl,
			timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
			maxBytes: ports.maxResponseBytes,
		},
		signal,
		"pi-research literature_fulltext",
	);
	const resolved = pmcid
		? { pmcid, pmid, doi, oaUrls: [] as OaLocation[] }
		: await resolveViaEuropePmc(client, endpoints.europepmc, doi, pmid);
	const xmlResult = await tryEuropePmcXml(
		client,
		endpoints.europepmc,
		resolved,
		params.sections,
		maxChars,
		signal,
	);
	if (xmlResult) return xmlResult;

	const email = ports.contactEmail ?? process.env.UNPAYWALL_EMAIL ?? process.env.PI_RESEARCH_CONTACT_EMAIL;
	const unpaywall =
		resolved.doi && email
			? await fetchUnpaywallMetadata(client, endpoints.unpaywall, resolved.doi, email)
			: undefined;
	const oaUrls = [...resolved.oaUrls, ...(unpaywall?.locations ?? [])];
	return versionedResult({
		status: (oaUrls.length || unpaywall?.bestOaLocation ? "oa_metadata_only" : "not_available") as
			| "oa_metadata_only"
			| "not_available",
		source: unpaywall?.bestOaLocation ? "unpaywall" : resolved.oaUrls.length ? "europepmc_metadata" : "none",
		pmcid: resolved.pmcid,
		pmid: resolved.pmid,
		doi: resolved.doi,
		title: resolved.title,
		isOpenAccess: unpaywall?.isOpenAccess ?? resolved.isOpenAccess,
		oaStatus: unpaywall?.oaStatus,
		bestOaLocation: unpaywall?.bestOaLocation,
		oaUrls,
		note: resolved.pmcid
			? "Europe PMC JATS XML was not available for this PMCID; returning legal OA metadata."
			: "No PMCID with Europe PMC JATS XML found; returning legal OA metadata.",
	});
}

const parameters = {
	type: "object",
	properties: {
		pmcid: { type: "string", description: "PubMed Central ID (e.g. PMC7255293)." },
		pmid: { type: "string", description: "PubMed ID (e.g. 32450107)." },
		doi: { type: "string", description: "Article DOI (e.g. 10.1038/...)." },
		sections: {
			type: "array",
			items: { type: "string" },
			description: 'Optional section filter (e.g. ["abstract", "methods", "results", "discussion"]).',
		},
		maxChars: {
			type: "integer",
			minimum: MIN_MAX_CHARS,
			maximum: MAX_MAX_CHARS,
			description: `Maximum characters of extracted full text to return (default ${DEFAULT_MAX_CHARS}).`,
		},
	},
	additionalProperties: false,
} as const;

export function registerLiteratureFulltextTool(pi: { registerTool(tool: object): void }) {
	pi.registerTool({
		name: "literature_fulltext",
		label: "Literature Full Text",
		...WEB_READ,
		description:
			"Fetch legal Open Access full text (Europe PMC JATS XML) by PMCID, PMID, or DOI and extract structured sections (Abstract, Introduction, Methods, Results, Discussion, Data Availability) with outline and character cap. Falls back to Unpaywall/Europe PMC OA metadata when JATS XML is unavailable.（获取开放获取论文全文与章节）",
		promptSnippet: "literature_fulltext({pmcid?, pmid?, doi?, sections?, maxChars?})",
		parameters,
		execute: (_id: string, params: LiteratureFulltextParams, signal?: AbortSignal) =>
			literatureFulltext(params, signal),
	});
}
