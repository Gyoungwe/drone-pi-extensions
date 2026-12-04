import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { versionedResult, WEB_READ } from "../tool-meta.js";
import {
	type GetJson,
	LITERATURE_ENDPOINTS,
	LITERATURE_PROVIDERS,
	type LiteratureHit,
	type LiteratureProvider,
	type LiteratureQuery,
	SEARCHERS,
} from "./literature-providers.js";

/**
 * `literature_search` (T769c, merged into T768f): searches OpenAlex, Crossref and PubMed through
 * their key-free public APIs and returns the hits with one search receipt per provider, so a
 * systematic review can record every query mechanically. Only the query, the year range and the
 * limit leave this machine.
 */

const TIMEOUT_MS = 20_000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

export interface LiteratureSearchParams {
	query: string;
	providers?: LiteratureProvider[];
	years?: { from?: number; to?: number };
	limit?: number;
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
	endpoints: Readonly<Record<LiteratureProvider, string>>;
	now(): Date;
}

const defaultPorts: LiteratureSearchPorts = { fetch, endpoints: LITERATURE_ENDPOINTS, now: () => new Date() };

function jsonGetter(fetchImpl: typeof fetch, signal: AbortSignal | undefined): GetJson {
	return async (url) => {
		const timeout = AbortSignal.timeout(TIMEOUT_MS);
		const response = await fetchImpl(url, {
			headers: { accept: "application/json", "user-agent": "pi-research literature_search" },
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`HTTP ${response.status} from ${url.host}`);
		}
		return response.json();
	};
}

function normalize(params: LiteratureSearchParams): LiteratureQuery & { providers: LiteratureProvider[] } {
	const query = typeof params.query === "string" ? params.query.trim() : "";
	if (!query) throw new Error("literature_search: give a query");
	const providers = params.providers?.length ? [...new Set(params.providers)] : [...LITERATURE_PROVIDERS];
	const unknown = providers.filter((item) => !LITERATURE_PROVIDERS.includes(item));
	if (unknown.length) throw new Error(`literature_search: unknown provider ${unknown.join(", ")}`);
	const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(params.limit ?? DEFAULT_LIMIT)));
	const { from, to } = params.years ?? {};
	if (from && to && from > to) throw new Error("literature_search: years.from is after years.to");
	return { query, providers, limit, from, to };
}

export async function literatureSearch(
	params: LiteratureSearchParams,
	signal?: AbortSignal,
	ports: LiteratureSearchPorts = defaultPorts,
) {
	const { providers, ...q } = normalize(params);
	const get = jsonGetter(ports.fetch, signal);
	const years = q.from || q.to ? { from: q.from, to: q.to } : undefined;
	const runs = await Promise.all(
		providers.map(async (provider) => {
			const base = { provider, query: q.query, years, limit: q.limit };
			try {
				const answer = await SEARCHERS[provider](get, ports.endpoints[provider], q);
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
				const message = errorMessage(error);
				const receipt: LiteratureReceipt = {
					...base,
					status: "error",
					returned: 0,
					retrievedAt: ports.now().toISOString(),
					error: message,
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
	return versionedResult({ query: q.query, receipts, hits: runs.flatMap((run) => run.hits) });
}

const parameters = {
	type: "object",
	properties: {
		query: { type: "string", description: "Search words, as typed into a literature database." },
		providers: {
			type: "array",
			items: { type: "string", enum: [...LITERATURE_PROVIDERS] },
			description: "Databases to search (default all: openalex, crossref, pubmed).",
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

export function registerLiteratureSearchTool(pi: { registerTool(tool: object): void }) {
	pi.registerTool({
		name: "literature_search",
		label: "Literature Search",
		...WEB_READ,
		description:
			"Search OpenAlex, Crossref and PubMed (key-free public APIs) for papers. Returns title, authors, year, venue, DOI and link per hit, plus one search receipt per provider (query, year range, total, returned, time, error). Only the query, years and limit are sent.",
		promptSnippet: "literature_search({query, years?: {from, to}})",
		parameters,
		execute: (_id: string, params: LiteratureSearchParams, signal?: AbortSignal) =>
			literatureSearch(params, signal),
	});
}
