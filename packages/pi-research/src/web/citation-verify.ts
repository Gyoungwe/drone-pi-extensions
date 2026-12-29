import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import {
	type CredentialEvents,
	redactSecretsFromText,
	requestHostApiKey,
	sanitizeApiKey,
	sanitizeError,
} from "../host-credentials.js";
import { versionedResult, WEB_READ } from "../tool-meta.js";
import {
	type CanonicalMetadata,
	type CitationInput,
	type CitationNotice,
	type CitationVerdict,
	computeMismatches,
	mergeMetadata,
	parseCrossrefWork,
	parseEuropePmcWork,
	parseOpenAlexWork,
} from "./citation-parsers.js";
import {
	type AssertUrl,
	createPublicHttpClient,
	DEFAULT_HTTP_TIMEOUT_MS,
	normalizeBareDoi,
	normalizeNumericPmid,
	type PublicHttpClient,
} from "./public-http.js";

/**
 * `citation_verify` (T811c): three-source cross-verification (Crossref, OpenAlex, Europe PMC)
 * for hallucinated/fake DOIs, metadata tampering, and retractions/expressions of concern/errata.
 */

export type {
	CanonicalMetadata,
	CitationInput,
	CitationNotice,
	CitationVerdict,
} from "./citation-parsers.js";

const MAX_BATCH = 25;

export interface VerifyEndpoints {
	crossref: string;
	openalex: string;
	europepmc: string;
}

export const VERIFY_ENDPOINTS: Readonly<VerifyEndpoints> = Object.freeze({
	crossref: "https://api.crossref.org",
	openalex: "https://api.openalex.org",
	europepmc: "https://www.ebi.ac.uk",
});

export type SourceCheckStatus = "found" | "not_found" | "error" | "skipped";

export interface CitationVerificationResult {
	index: number;
	input: CitationInput;
	verdict: CitationVerdict;
	canonical?: CanonicalMetadata;
	mismatches: string[];
	notices: CitationNotice[];
	sourcesChecked: string[];
	sourceStatus: Record<"crossref" | "openalex" | "europepmc", SourceCheckStatus>;
	sourceErrors?: Record<string, string>;
}

export interface CitationVerifyPorts {
	fetch: typeof fetch;
	endpoints?: Partial<typeof VERIFY_ENDPOINTS>;
	contactEmail?: string;
	openalexApiKey?: string;
	events?: CredentialEvents;
	assertUrl?: AssertUrl;
}

const defaultPorts: CitationVerifyPorts = { fetch, endpoints: VERIFY_ENDPOINTS };

async function queryCrossref(
	client: PublicHttpClient,
	base: string,
	doi: string,
	signal: AbortSignal | undefined,
): Promise<{
	checked: boolean;
	found?: boolean;
	meta: CanonicalMetadata;
	notices: CitationNotice[];
	error?: string;
}> {
	try {
		const url = new URL(`/works/${encodeURIComponent(doi)}`, base);
		const res = await client.getJsonOrNull(url);
		if (res.status === 404) return { checked: true, found: false, meta: {}, notices: [] };
		const parsed = parseCrossrefWork(res.data, doi);
		return { checked: true, found: true, meta: parsed.meta, notices: parsed.notices };
	} catch (error) {
		if (signal?.aborted) throw sanitizeError(error);
		return { checked: false, meta: {}, notices: [], error: errorMessage(error) };
	}
}

async function queryOpenAlex(
	client: PublicHttpClient,
	base: string,
	doi: string,
	signal: AbortSignal | undefined,
	apiKey?: string,
): Promise<{
	checked: boolean;
	found: boolean;
	meta: CanonicalMetadata;
	notices: CitationNotice[];
	error?: string;
}> {
	try {
		const url = new URL(`/works/https://doi.org/${encodeURIComponent(doi)}`, base);
		url.searchParams.set("select", "id,doi,title,publication_year,is_retracted,authorships,biblio,type");
		if (apiKey) url.searchParams.set("api_key", apiKey);
		const res = await client.getJsonOrNull(url);
		if (res.status === 404 || !res.data) return { checked: true, found: false, meta: {}, notices: [] };
		const parsed = parseOpenAlexWork(res.data);
		return { checked: true, found: true, meta: parsed.meta, notices: parsed.notices };
	} catch (error) {
		if (signal?.aborted) throw sanitizeError(error, [apiKey]);
		return {
			checked: false,
			found: false,
			meta: {},
			notices: [],
			error: redactSecretsFromText(errorMessage(error), [apiKey]),
		};
	}
}

async function queryEuropePmc(
	client: PublicHttpClient,
	base: string,
	doi: string | undefined,
	pmid: string | undefined,
	signal: AbortSignal | undefined,
): Promise<{
	checked: boolean;
	found: boolean;
	meta: CanonicalMetadata;
	notices: CitationNotice[];
	error?: string;
}> {
	try {
		const url = new URL("/europepmc/webservices/rest/search", base);
		url.searchParams.set("query", doi ? `DOI:"${doi}"` : `EXT_ID:${pmid}`);
		url.searchParams.set("resultType", "core");
		url.searchParams.set("pageSize", "1");
		url.searchParams.set("format", "json");
		const parsed = parseEuropePmcWork(await client.getJson(url));
		return { checked: true, ...parsed };
	} catch (error) {
		if (signal?.aborted) throw sanitizeError(error);
		return { checked: false, found: false, meta: {}, notices: [], error: errorMessage(error) };
	}
}

function resolveVerdict(notices: CitationNotice[], mismatches: string[]): CitationVerdict {
	if (notices.some((n) => n.kind === "retraction")) return "RETRACTED";
	if (notices.some((n) => n.kind === "concern")) return "CONCERN";
	if (mismatches.length > 0) return "MISMATCH";
	if (notices.some((n) => n.kind === "correction")) return "CORRECTED";
	return "VERIFIED";
}

function toSourceStatus(
	queried: boolean,
	res: { checked: boolean; found?: boolean; error?: string },
): SourceCheckStatus {
	if (!queried) return "skipped";
	if (res.error || !res.checked) return "error";
	return res.found ? "found" : "not_found";
}

async function queryAllSources(
	initialDoi: string | undefined,
	pmid: string | undefined,
	client: PublicHttpClient,
	endpoints: typeof VERIFY_ENDPOINTS,
	signal: AbortSignal | undefined,
	openalexApiKey?: string,
) {
	let doi = initialDoi;
	const epmcFirst =
		!doi && pmid ? await queryEuropePmc(client, endpoints.europepmc, undefined, pmid, signal) : undefined;
	if (epmcFirst?.meta.doi) doi = epmcFirst.meta.doi;
	const [cr, oa, epmc] = doi
		? await Promise.all([
				queryCrossref(client, endpoints.crossref, doi, signal),
				queryOpenAlex(client, endpoints.openalex, doi, signal, openalexApiKey),
				epmcFirst
					? Promise.resolve(epmcFirst)
					: queryEuropePmc(client, endpoints.europepmc, doi, pmid, signal),
			])
		: [
				{ checked: false, found: undefined, meta: {}, notices: [], error: undefined },
				{ checked: false, found: false, meta: {}, notices: [], error: undefined },
				epmcFirst ?? { checked: false, found: false, meta: {}, notices: [], error: undefined },
			];
	return { doi, cr, oa, epmc };
}

async function verifyOneCitation(
	index: number,
	input: CitationInput,
	client: PublicHttpClient,
	endpoints: typeof VERIFY_ENDPOINTS,
	signal: AbortSignal | undefined,
	openalexApiKey?: string,
): Promise<CitationVerificationResult> {
	const initialDoi = input.doi ? normalizeBareDoi(input.doi) : undefined;
	const pmid = input.pmid ? normalizeNumericPmid(input.pmid) : undefined;
	if (!initialDoi && !pmid) {
		return {
			index,
			input,
			verdict: "NOT_FOUND",
			mismatches: ["missing valid doi or pmid"],
			notices: [],
			sourcesChecked: [],
			sourceStatus: { crossref: "skipped", openalex: "skipped", europepmc: "skipped" },
		};
	}

	const { doi, cr, oa, epmc } = await queryAllSources(
		initialDoi,
		pmid,
		client,
		endpoints,
		signal,
		openalexApiKey,
	);
	const sourcesChecked = [
		...(cr.checked ? ["crossref"] : []),
		...(oa.checked ? ["openalex"] : []),
		...(epmc.checked ? ["europepmc"] : []),
	];
	const sourceStatus: Record<"crossref" | "openalex" | "europepmc", SourceCheckStatus> = {
		crossref: toSourceStatus(Boolean(doi), cr),
		openalex: toSourceStatus(Boolean(doi), oa),
		europepmc: toSourceStatus(true, epmc),
	};
	const sourceErrors: Record<string, string> = {};
	if (cr.error) sourceErrors.crossref = cr.error;
	if (oa.error) sourceErrors.openalex = oa.error;
	if (epmc.error) sourceErrors.europepmc = epmc.error;
	const notices = [...cr.notices, ...oa.notices, ...epmc.notices];
	const foundAny = cr.found === true || oa.found || epmc.found;

	if (!foundAny) {
		const authoritativeNotFound = doi ? cr.checked && cr.found === false : epmc.checked && !epmc.found;
		return {
			index,
			input,
			verdict: authoritativeNotFound ? "NOT_FOUND" : "UNVERIFIED",
			mismatches: [],
			notices,
			sourcesChecked,
			sourceStatus,
			...(Object.keys(sourceErrors).length ? { sourceErrors } : {}),
		};
	}

	const canonical = mergeMetadata(cr.meta, oa.meta, epmc.meta);
	const mismatches = computeMismatches(input, canonical);
	return {
		index,
		input,
		verdict: resolveVerdict(notices, mismatches),
		canonical,
		mismatches,
		notices,
		sourcesChecked,
		sourceStatus,
		...(Object.keys(sourceErrors).length ? { sourceErrors } : {}),
	};
}

export async function citationVerify(
	params: { citations: CitationInput[] },
	signal?: AbortSignal,
	ports: CitationVerifyPorts = defaultPorts,
) {
	if (!Array.isArray(params.citations) || params.citations.length === 0)
		throw new Error("citation_verify: provide a non-empty citations array");
	if (params.citations.length > MAX_BATCH)
		throw new Error(
			`citation_verify: at most ${MAX_BATCH} citations per call (got ${params.citations.length})`,
		);
	const endpoints = { ...VERIFY_ENDPOINTS, ...ports.endpoints };
	const email = ports.contactEmail ?? process.env.PI_RESEARCH_CONTACT_EMAIL ?? process.env.UNPAYWALL_EMAIL;
	const ua = email ? `Drone/1.0 (mailto:${email})` : "Drone/1.0 (pi-research citation_verify)";
	const client = createPublicHttpClient(
		{ fetch: ports.fetch, assertUrl: ports.assertUrl, timeoutMs: DEFAULT_HTTP_TIMEOUT_MS },
		signal,
		ua,
	);
	const openalexApiKey =
		sanitizeApiKey(ports.openalexApiKey) ?? (await requestHostApiKey(ports.events, "openalex")).apiKey;
	const results = await Promise.all(
		params.citations.map((item, index) =>
			verifyOneCitation(index, item, client, endpoints, signal, openalexApiKey),
		),
	);
	const summary = {
		verified: results.filter((r) => r.verdict === "VERIFIED").length,
		retracted: results.filter((r) => r.verdict === "RETRACTED").length,
		concern: results.filter((r) => r.verdict === "CONCERN").length,
		corrected: results.filter((r) => r.verdict === "CORRECTED").length,
		mismatch: results.filter((r) => r.verdict === "MISMATCH").length,
		notFound: results.filter((r) => r.verdict === "NOT_FOUND").length,
		unverified: results.filter((r) => r.verdict === "UNVERIFIED").length,
	};
	return versionedResult({ checked: results.length, summary, results });
}

const parameters = {
	type: "object",
	properties: {
		citations: {
			type: "array",
			minItems: 1,
			maxItems: MAX_BATCH,
			items: {
				type: "object",
				properties: {
					doi: { type: "string" },
					pmid: { type: "string" },
					title: { type: "string" },
					firstAuthor: { type: "string" },
					year: { type: "integer" },
					volume: { type: "string" },
					issue: { type: "string" },
					pages: { type: "string" },
				},
				additionalProperties: false,
			},
			description: `List of citations to verify (1–${MAX_BATCH} items per call).`,
		},
	},
	required: ["citations"],
	additionalProperties: false,
} as const;

export function registerCitationVerifyTool(pi: {
	registerTool(tool: object): void;
	events?: CredentialEvents;
}) {
	pi.registerTool({
		name: "citation_verify",
		label: "Citation Verify",
		...WEB_READ,
		description:
			"Cross-verify 1–25 citations against Crossref, OpenAlex and Europe PMC for fake/hallucinated DOIs (404), metadata mismatches (title, firstAuthor, year, volume, issue, pages), and retraction/concern/erratum notices.（核验引文DOI真假与撤稿状态）",
		promptSnippet: "citation_verify({citations: [{doi?, pmid?, title?, firstAuthor?, year?}]})",
		parameters,
		execute: (_id: string, params: { citations: CitationInput[] }, signal?: AbortSignal) =>
			citationVerify(params, signal, { ...defaultPorts, events: pi.events }),
	});
}
