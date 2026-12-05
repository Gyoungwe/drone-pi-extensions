import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { versionedResult, WEB_READ } from "../tool-meta.js";
import { fetchIciteMetrics } from "./literature-icite.js";
import {
	BIORXIV_API_ENDPOINT,
	DEFAULT_LITERATURE_PROVIDERS,
	LITERATURE_ENDPOINTS,
	LITERATURE_PROVIDERS,
	type LiteratureHit,
	type LiteratureProvider,
	type LiteratureQuery,
	SEARCHERS,
} from "./literature-providers.js";
import { type AssertUrl, createPublicHttpClient, DEFAULT_HTTP_TIMEOUT_MS } from "./public-http.js";

/**
 * `literature_search` (T769c, T811c): searches OpenAlex, Crossref, PubMed, Europe PMC,
 * bioRxiv/medRxiv preprints, arXiv, Semantic Scholar and NIH iCite through their key-free public
 * APIs and returns hits with one search receipt per provider.
 */

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

export interface LiteratureSearchParams {
	query: string;
	source?: LiteratureProvider;
	providers?: LiteratureProvider[];
	years?: { from?: number; to?: number };
	limit?: number;
	enrichIcite?: boolean;
}

/** One provider's part of the search, kept whether it succeeded or not. */
export interface LiteratureReceipt {
	provider: LiteratureProvider;
	query: string;
	years?: { from?: number; to?: number };
	limit: number;
	status: "ok" | "error";
	/** Total matches the provider reported; absent on error. */
	total?: number;
	returned: number;
	retrievedAt: string;
	error?: string;
}

export interface LiteratureSearchPorts {
	fetch: typeof fetch;
	endpoints?: Partial<Readonly<Record<LiteratureProvider, string>>>;
	biorxivApiEndpoint?: string;
	s2ApiKey?: string;
	assertUrl?: AssertUrl;
	now(): Date;
}

const defaultPorts: LiteratureSearchPorts = {
	fetch,
	endpoints: LITERATURE_ENDPOINTS,
	biorxivApiEndpoint: BIORXIV_API_ENDPOINT,
	now: () => new Date(),
};

function normalize(
	params: LiteratureSearchParams,
): LiteratureQuery & { providers: LiteratureProvider[]; enrichIcite: boolean } {
	const query = typeof params.query === "string" ? params.query.trim() : "";
	if (!query) throw new Error("literature_search: give a query");
	const requested = params.providers?.length
		? params.providers
		: params.source
			? [params.source]
			: [...DEFAULT_LITERATURE_PROVIDERS];
	const providers = [...new Set(requested)];
	const unknown = providers.filter((item) => !LITERATURE_PROVIDERS.includes(item));
	if (unknown.length) throw new Error(`literature_search: unknown provider ${unknown.join(", ")}`);
	const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(params.limit ?? DEFAULT_LIMIT)));
	const { from, to } = params.years ?? {};
	if (from && to && from > to) throw new Error("literature_search: years.from is after years.to");
	return { query, providers, limit, from, to, enrichIcite: params.enrichIcite === true };
}

export async function literatureSearch(
	params: LiteratureSearchParams,
	signal?: AbortSignal,
	ports: LiteratureSearchPorts = defaultPorts,
) {
	const { providers, enrichIcite, ...q } = normalize(params);
	const endpoints = { ...LITERATURE_ENDPOINTS, ...ports.endpoints };
	const client = createPublicHttpClient(
		{ fetch: ports.fetch, assertUrl: ports.assertUrl, timeoutMs: DEFAULT_HTTP_TIMEOUT_MS },
		signal,
		"pi-research literature_search",
	);
	const ctx = {
		biorxivApiBase: ports.biorxivApiEndpoint ?? BIORXIV_API_ENDPOINT,
		s2ApiKey: ports.s2ApiKey ?? process.env.S2_API_KEY,
	};
	const years = q.from || q.to ? { from: q.from, to: q.to } : undefined;
	const runs = await Promise.all(
		providers.map(async (provider) => {
			const base = { provider, query: q.query, years, limit: q.limit };
			try {
				const answer = await SEARCHERS[provider](client, endpoints[provider], q, ctx);
				const receipt: LiteratureReceipt = {
					...base,
					status: "ok",
					total: answer.total,
					returned: answer.hits.length,
					retrievedAt: ports.now().toISOString(),
				};
				return { receipt, hits: answer.hits };
			} catch (error) {
				// One provider failing leaves the others usable; its receipt records the failure.
				if (signal?.aborted) throw error;
				const receipt: LiteratureReceipt = {
					...base,
					status: "error",
					returned: 0,
					retrievedAt: ports.now().toISOString(),
					error: errorMessage(error),
				};
				return { receipt, hits: [] as LiteratureHit[] };
			}
		}),
	);
	const receipts = runs.map((run) => run.receipt);
	if (receipts.every((receipt) => receipt.status === "error"))
		throw new Error(
			`literature_search: every provider failed: ${receipts.map((item) => `${item.provider}: ${item.error}`).join("; ")}`,
		);
	const hits = runs.flatMap((run) => run.hits);
	let iciteEnriched: number | undefined;
	let iciteError: string | undefined;
	if (enrichIcite) {
		const pmids = hits.flatMap((hit) => (hit.pmid && !hit.icite ? [hit.pmid] : []));
		if (pmids.length) {
			try {
				const metrics = await fetchIciteMetrics(client, endpoints.icite, pmids);
				let count = 0;
				for (const hit of hits) {
					const found = hit.pmid ? metrics.get(hit.pmid) : undefined;
					if (found) {
						hit.icite = found.metrics;
						count++;
					}
				}
				iciteEnriched = count;
			} catch (error) {
				if (signal?.aborted) throw error;
				iciteError = errorMessage(error);
			}
		} else {
			iciteEnriched = 0;
		}
	}
	return versionedResult({
		query: q.query,
		receipts,
		hits,
		...(iciteEnriched !== undefined ? { iciteEnriched } : {}),
		...(iciteError ? { iciteError } : {}),
	});
}

const parameters = {
	type: "object",
	properties: {
		query: { type: "string", description: "Search words, preprint DOI, or PMIDs (for icite)." },
		source: {
			type: "string",
			enum: [...LITERATURE_PROVIDERS],
			description: "Single database shorthand (alternative to providers).",
		},
		providers: {
			type: "array",
			items: { type: "string", enum: [...LITERATURE_PROVIDERS] },
			description:
				"Databases to search (default: openalex, crossref, pubmed). Also supports europepmc, biorxiv, medrxiv, preprint, arxiv, semanticscholar, icite.",
		},
		years: {
			type: "object",
			properties: { from: { type: "integer" }, to: { type: "integer" } },
			additionalProperties: false,
			description: "Publication year range, inclusive.",
		},
		limit: {
			type: "integer",
			minimum: 1,
			maximum: MAX_LIMIT,
			description: `Hits per provider (default ${DEFAULT_LIMIT}).`,
		},
		enrichIcite: {
			type: "boolean",
			description:
				"When true, enrich hits that have a PMID with NIH iCite citation metrics (RCR, percentile, APT).",
		},
	},
	required: ["query"],
	additionalProperties: false,
} as const;

export function registerLiteratureSearchTool(pi: { registerTool(tool: object): void }) {
	pi.registerTool({
		name: "literature_search",
		label: "Literature Search",
		...WEB_READ,
		description:
			"Search OpenAlex, Crossref, PubMed, Europe PMC, bioRxiv/medRxiv preprints, arXiv, Semantic Scholar and NIH iCite (key-free public APIs). Returns structured hits with one search receipt per provider, optional preprint-to-journal DOI resolution, and optional NIH iCite RCR/APT enrichment.",
		promptSnippet: "literature_search({query, source?, providers?, years?: {from, to}, enrichIcite?})",
		parameters,
		execute: (_id: string, params: LiteratureSearchParams, signal?: AbortSignal) =>
			literatureSearch(params, signal),
	});
}
