import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { researchConfig } from "../config.js";
import { versionedResult, WEB_READ } from "../tool-meta.js";
import {
	captureBodies,
	isUnsupportedSearchError,
	SEARCH_ALTERNATIVES,
	type SearchAdapter,
	type SearchSource,
	SUPPORTED_SEARCH_PROVIDERS,
	sanitizeSearchError,
	searchAdapter,
	validateSearchBaseUrl,
} from "./search-model.js";

/**
 * `web_search`: the configured search model (`pi-research.searchModel`, `PI_RESEARCH_SEARCH_MODEL`,
 * default `deepseek/deepseek-flash`) searches the web and answers with its sources. Parameters
 * follow pi-web-access's `web_search` so the two can stand in for each other; only the query
 * words and the two filters leave this machine, never the conversation.
 */

const MAX_QUERIES = 4;
const DEFAULT_RESULTS = 5;
const RECENCY = ["day", "week", "month", "year"] as const;
const SWITCH_FIX =
	'set "pi-research": { "searchModel": "deepseek/deepseek-flash" } in Pi settings or PI_RESEARCH_SEARCH_MODEL to a search-capable model (deepseek, openai-completions, or openai-responses) with a valid baseUrl and credentials. For academic papers use literature_search; for a known URL use fetch_content.';

export interface WebSearchParams {
	query?: string;
	queries?: string[];
	numResults?: number;
	recencyFilter?: (typeof RECENCY)[number];
	domainFilter?: string[];
}

/** The slice of Pi's extension context the tool calls. */
export interface SearchModelContext {
	modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
		hasConfiguredAuth(model: Model<Api>): boolean;
		complete(
			model: Model<Api>,
			context: Context,
			options?: {
				signal?: AbortSignal;
				fetch?: typeof fetch;
				onPayload?: (payload: unknown) => unknown;
			},
		): Promise<AssistantMessage>;
	};
}

const SYSTEM_PROMPT =
	"You are a web search assistant. Search the web for the user's query, then answer briefly with the facts you found and cite every source. Do not answer from memory alone.";

/** The only text sent to the search model: the query and the two optional filters. */
export function searchPrompt(query: string, params: WebSearchParams): string {
	const lines = [`Search the web for: ${query}`];
	if (params.recencyFilter) lines.push(`Only use results published within the last ${params.recencyFilter}.`);
	const domains = (params.domainFilter ?? []).map((item) => item.trim()).filter(Boolean);
	const only = domains.filter((item) => !item.startsWith("-"));
	const without = domains.filter((item) => item.startsWith("-")).map((item) => item.slice(1));
	if (only.length) lines.push(`Only use results from: ${only.join(", ")}.`);
	if (without.length) lines.push(`Exclude results from: ${without.join(", ")}.`);
	return lines.join("\n");
}

type Resolved = { ok: true; model: Model<Api>; adapter: SearchAdapter } | { ok: false; reason: string };

type SingleOutcome =
	| { ok: true; search: { query: string; answer: string; results: SearchSource[] } }
	| { ok: false; status: "unsupported" | "unavailable"; reason: string };

function resolveSearchModel(reference: string, ctx: SearchModelContext): Resolved {
	const slash = reference.indexOf("/");
	if (slash <= 0 || slash === reference.length - 1)
		return { ok: false, reason: `"${reference}" is not a provider/model reference` };
	const model = ctx.modelRegistry.find(reference.slice(0, slash), reference.slice(slash + 1));
	if (!model) return { ok: false, reason: `Pi has no model ${reference}` };
	if (!ctx.modelRegistry.hasConfiguredAuth(model))
		return {
			ok: false,
			reason: `provider ${model.provider} (${reference}) has no credentials in Pi (/login or its API key variable)`,
		};
	const adapter = searchAdapter(model);
	if (!adapter)
		return {
			ok: false,
			reason: `${model.provider} (${model.api}) for "${reference}" has no web search adapter; supported: ${SUPPORTED_SEARCH_PROVIDERS.join(", ")}`,
		};
	const baseUrl = validateSearchBaseUrl(model.baseUrl, reference);
	if (!baseUrl.ok) return { ok: false, reason: baseUrl.reason };
	return { ok: true, model, adapter };
}

function classifyFailure(
	reference: string,
	adapter: SearchAdapter,
	rawMessage: string,
): Extract<SingleOutcome, { ok: false }> {
	const safe = sanitizeSearchError(rawMessage);
	if (isUnsupportedSearchError(safe)) {
		return {
			ok: false,
			status: "unsupported",
			reason: `Model "${reference}" (${adapter.label}) does not support web search: ${safe}`,
		};
	}
	return {
		ok: false,
		status: "unavailable",
		reason: `web_search request to "${reference}" (${adapter.label}) failed: ${safe}`,
	};
}

async function searchOnce(
	query: string,
	params: WebSearchParams,
	resolved: Extract<Resolved, { ok: true }>,
	ctx: SearchModelContext,
	signal: AbortSignal | undefined,
): Promise<SingleOutcome> {
	const reference = `${resolved.model.provider}/${resolved.model.id}`;
	const capture = captureBodies(fetch, reference);
	let reply: AssistantMessage;
	try {
		reply = await ctx.modelRegistry.complete(
			resolved.model,
			{
				systemPrompt: SYSTEM_PROMPT,
				messages: [{ role: "user", content: searchPrompt(query, params), timestamp: Date.now() }],
			},
			{
				signal,
				fetch: capture.fetch,
				onPayload: (payload) => resolved.adapter.payload(payload as Record<string, unknown>),
			},
		);
	} catch (error) {
		if (signal?.aborted) throw error;
		return classifyFailure(
			reference,
			resolved.adapter,
			error instanceof Error ? error.message : String(error),
		);
	}
	if (reply.stopReason === "aborted" || signal?.aborted) {
		throw new Error(`web_search: ${reference} aborted`);
	}
	if (reply.stopReason === "error") {
		return classifyFailure(reference, resolved.adapter, reply.errorMessage ?? reply.stopReason);
	}
	const answer = reply.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("")
		.trim();
	const rawBody = await capture.last().catch((error: unknown) => {
		if (signal?.aborted) throw error;
		return "";
	});
	const sources = resolved.adapter.sources(rawBody);
	if (resolved.adapter.id !== "deepseek" && sources.length === 0) {
		return {
			ok: false,
			status: "unsupported",
			reason: `Model "${reference}" (${resolved.adapter.label}) replied without web search sources or citations, so it does not appear to have built-in web search enabled.`,
		};
	}
	return {
		ok: true,
		search: { query, answer, results: sources.slice(0, params.numResults ?? DEFAULT_RESULTS) },
	};
}

function degradedResult(
	status: "not-configured" | "unsupported" | "unavailable",
	searchModel: string,
	reason: string,
	adapter?: SearchAdapter,
) {
	const fix =
		status === "unavailable"
			? `Verify "${searchModel}" is reachable and has valid credentials, or ${SWITCH_FIX}`
			: `${SWITCH_FIX[0].toUpperCase()}${SWITCH_FIX.slice(1)}`;
	return versionedResult({
		status,
		searchModel,
		...(adapter ? { adapter: adapter.label } : {}),
		reason,
		fix,
		alternatives: [...SEARCH_ALTERNATIVES],
	});
}

function queriesOf(params: WebSearchParams): string[] {
	const all = [...(params.queries ?? []), ...(params.query ? [params.query] : [])];
	return [...new Set(all.map((item) => item.trim()).filter(Boolean))].slice(0, MAX_QUERIES);
}

export async function webSearch(
	params: WebSearchParams,
	searchModel: string,
	ctx: SearchModelContext,
	signal?: AbortSignal,
) {
	const queries = queriesOf(params);
	if (!queries.length) throw new Error("web_search: give query or queries");
	const resolved = resolveSearchModel(searchModel, ctx);
	if (!resolved.ok) return degradedResult("not-configured", searchModel, resolved.reason);
	const outcomes = await Promise.all(
		queries.map((query) => searchOnce(query, params, resolved, ctx, signal)),
	);
	const succeeded = outcomes.flatMap((outcome) => (outcome.ok ? [outcome.search] : []));
	const failed = outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome]));
	if (!succeeded.length) {
		const status = failed.some((item) => item.status === "unsupported") ? "unsupported" : "unavailable";
		const reason = [...new Set(failed.map((item) => item.reason))].join("; ");
		return degradedResult(status, searchModel, reason, resolved.adapter);
	}
	if (failed.length) {
		return versionedResult({
			status: "ok",
			searchModel,
			searches: succeeded,
			warnings: [...new Set(failed.map((item) => item.reason))],
		});
	}
	return versionedResult({ status: "ok", searchModel, searches: succeeded });
}

const parameters = {
	type: "object",
	properties: {
		query: { type: "string", description: "Single search query." },
		queries: {
			type: "array",
			items: { type: "string" },
			description: `Several queries with varied angles, searched concurrently (at most ${MAX_QUERIES}); each gets its own answer.`,
		},
		numResults: {
			type: "integer",
			minimum: 1,
			maximum: 20,
			description: `Sources per query (default ${DEFAULT_RESULTS}).`,
		},
		recencyFilter: { type: "string", enum: [...RECENCY], description: "Only results this recent." },
		domainFilter: {
			type: "array",
			items: { type: "string" },
			description: "Limit to these domains; prefix with - to exclude one.",
		},
	},
	additionalProperties: false,
} as const;

export function registerWebSearchTool(pi: { registerTool(tool: object): void; getSettings(): unknown }) {
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		...WEB_READ,
		description:
			"Search the web through the configured search model (pi-research.searchModel, default deepseek/deepseek-flash; supports deepseek, openai-completions, and openai-responses models) and return a short answer with source links ({title, url, snippet}) per query. Only the query and filters are sent. Degrades with actionable guidance (status not-configured, unsupported, or unavailable) when the model cannot search or lacks credentials.（联网搜索网页与最新科研资讯）",
		promptSnippet: "web_search({query}) or web_search({queries:[...]})",
		parameters,
		execute: (
			_id: string,
			params: WebSearchParams,
			signal: AbortSignal | undefined,
			_update: unknown,
			ctx: SearchModelContext,
		) => webSearch(params, researchConfig(pi.getSettings()).searchModel, ctx, signal),
	});
}
