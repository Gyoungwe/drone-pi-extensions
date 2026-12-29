import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import {
	type CredentialEvents,
	redactPayloadSecrets,
	redactSecretsFromText,
	requestHostApiKey,
	sanitizeApiKey,
	sanitizeError,
} from "../host-credentials.js";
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
import { abstracts, doiPattern, metadataFetch, publicQuery } from "./public-index.js";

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
	openalexApiKey?: string;
	ncbiApiKey?: string;
	s2ApiKey?: string;
	events?: CredentialEvents;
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

function searchClient(ports: LiteratureSearchPorts, signal?: AbortSignal) {
	return createPublicHttpClient(
		{ fetch: ports.fetch, assertUrl: ports.assertUrl, timeoutMs: DEFAULT_HTTP_TIMEOUT_MS },
		signal,
		"pi-research literature_search",
	);
}

async function resolveSearchCredentials(
	providers: readonly LiteratureProvider[],
	ports: LiteratureSearchPorts,
) {
	const openalexApiKey =
		sanitizeApiKey(ports.openalexApiKey) ??
		(providers.includes("openalex") ? (await requestHostApiKey(ports.events, "openalex")).apiKey : undefined);
	const ncbiApiKey =
		sanitizeApiKey(ports.ncbiApiKey) ??
		(providers.includes("pubmed") ? (await requestHostApiKey(ports.events, "ncbi")).apiKey : undefined);
	const s2ApiKey =
		sanitizeApiKey(ports.s2ApiKey) ??
		(providers.includes("semanticscholar")
			? (await requestHostApiKey(ports.events, "semantic-scholar")).apiKey
			: undefined) ??
		sanitizeApiKey(process.env.S2_API_KEY);
	const secrets = [openalexApiKey, ncbiApiKey, s2ApiKey];
	return { openalexApiKey, ncbiApiKey, s2ApiKey, secrets };
}

async function enrichHitsWithIcite(
	client: ReturnType<typeof searchClient>,
	endpoint: string,
	hits: LiteratureHit[],
	signal: AbortSignal | undefined,
	secrets: readonly (string | undefined)[],
) {
	const pmids = hits.flatMap((hit) => (hit.pmid && !hit.icite ? [hit.pmid] : []));
	if (!pmids.length)
		return { iciteEnriched: 0 as number | undefined, iciteError: undefined as string | undefined };
	try {
		const metrics = await fetchIciteMetrics(client, endpoint, pmids);
		let count = 0;
		for (const hit of hits) {
			const found = hit.pmid ? metrics.get(hit.pmid) : undefined;
			if (found) {
				hit.icite = found.metrics;
				count++;
			}
		}
		return { iciteEnriched: count, iciteError: undefined };
	} catch (error) {
		if (signal?.aborted) throw sanitizeError(error, secrets);
		return { iciteEnriched: undefined, iciteError: redactSecretsFromText(errorMessage(error), secrets) };
	}
}

export async function literatureSearch(
	params: LiteratureSearchParams,
	signal?: AbortSignal,
	ports: LiteratureSearchPorts = defaultPorts,
) {
	const { providers, enrichIcite, ...q } = normalize(params);
	const endpoints = { ...LITERATURE_ENDPOINTS, ...ports.endpoints };
	const client = searchClient(ports, signal);
	const { openalexApiKey, ncbiApiKey, s2ApiKey, secrets } = await resolveSearchCredentials(providers, ports);
	const ctx = {
		biorxivApiBase: ports.biorxivApiEndpoint ?? BIORXIV_API_ENDPOINT,
		openalexApiKey,
		ncbiApiKey,
		s2ApiKey,
	};
	const years = q.from || q.to ? { from: q.from, to: q.to } : undefined;
	const runs = await Promise.all(
		providers.map(async (provider) => {
			const base = { provider, query: q.query, years, limit: q.limit };
			try {
				const answer = await SEARCHERS[provider](client, endpoints[provider], q, ctx);
				if (provider === "pubmed" && ports.fetch === metadataFetch)
					await abstracts(client, answer.hits, ncbiApiKey);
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
				if (signal?.aborted) throw sanitizeError(error, secrets);
				const receipt: LiteratureReceipt = {
					...base,
					status: "error",
					returned: 0,
					retrievedAt: ports.now().toISOString(),
					error: redactSecretsFromText(errorMessage(error), secrets),
				};
				return { receipt, hits: [] as LiteratureHit[] };
			}
		}),
	);
	const receipts = runs.map((run) => run.receipt);
	if (receipts.every((receipt) => receipt.status === "error"))
		throw new Error(
			redactSecretsFromText(
				`literature_search: every provider failed: ${receipts.map((item) => `${item.provider}: ${item.error}`).join("; ")}`,
				secrets,
			),
		);
	const hits = redactPayloadSecrets(
		runs.flatMap((run) => run.hits),
		secrets,
	);
	const icite = enrichIcite
		? await enrichHitsWithIcite(client, endpoints.icite, hits, signal, secrets)
		: { iciteEnriched: undefined, iciteError: undefined };
	return versionedResult({
		query: q.query,
		receipts,
		hits,
		...(icite.iciteEnriched !== undefined ? { iciteEnriched: icite.iciteEnriched } : {}),
		...(icite.iciteError ? { iciteError: icite.iciteError } : {}),
	});
}

const indexes = ["pubmed", "crossref"] as const;
const parameters = {
	type: "object",
	properties: {
		query: {
			type: "string",
			description: "Public keywords or a bare DOI only. Never include private content.",
		},
		source: {
			type: "string",
			enum: indexes,
			description: "Single database shorthand (alternative to providers).",
		},
		providers: {
			type: "array",
			items: { type: "string", enum: indexes },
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
	},
	required: ["query"],
	additionalProperties: false,
} as const;

export function registerLiteratureSearchTool(pi: {
	registerTool(tool: object): void;
	events?: CredentialEvents;
}) {
	pi.registerTool({
		name: "literature_search",
		label: "Literature Search",
		...WEB_READ,
		description:
			"Search public PubMed and Crossref metadata only. Cite only DOI fields returned in hits. Report missing records explicitly; never invent identifiers.（检索PubMed与Crossref学术文献）",
		promptSnippet: "literature_search({query, source?, providers?, years?: {from, to}, limit?})",
		parameters,
		execute: (_id: string, params: LiteratureSearchParams, signal?: AbortSignal) => {
			const query = publicQuery(params.query);
			const providers = doiPattern.test(query)
				? ["crossref" as const]
				: params.providers?.length
					? params.providers
					: params.source
						? [params.source]
						: [...indexes];
			if (providers.some((item) => item !== "pubmed" && item !== "crossref") || params.enrichIcite)
				throw Error("Only PubMed and Crossref are available");
			return literatureSearch({ query, providers, years: params.years, limit: params.limit }, signal, {
				...defaultPorts,
				fetch: metadataFetch,
				events: pi.events,
			});
		},
	});
}
