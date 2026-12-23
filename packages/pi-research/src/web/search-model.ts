/**
 * The search model behind `web_search` (owner decision D9): a Pi model that searches the web on
 * its provider's side. pi-ai has no web search option and drops the source fields, so each
 * provider/API family needs a small adapter: `payload` turns its built-in search on through
 * `onPayload`, and `sources` reads grounded citations from a copy of the raw response taken
 * through `fetch`.
 *
 * DeepSeek (`deepseek:openai-completions`) uses its native server tool; other OpenAI-compatible
 * models (`openai-completions`, `openai-responses`, etc.) use generic adapters that gracefully
 * degrade with actionable guidance when the upstream model lacks web search or fails.
 */

import { redactSecrets } from "@gyoungwe/node-runtime/scrub-secrets";
import { isPrivateOrReservedIp, normalizeHostname } from "@gyoungwe/node-runtime/url-guard";

export interface SearchSource {
	title: string;
	url: string;
	snippet?: string;
	site?: string;
	publishedAt?: string;
	/** Whether the answer cites this source. */
	cited: boolean;
}

export interface SearchAdapter {
	readonly id: "deepseek" | "openai-completions" | "openai-responses";
	readonly label: string;
	payload(payload: Record<string, unknown>): Record<string, unknown>;
	sources(body: string): SearchSource[];
}

export type BaseUrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

const SECRET_QUERY_PARAM =
	/^(?:x-api-key|api[_-]?key|key|token|access[_-]?token|secret|client[_-]?secret|auth|authorization|password|passwd|credential|private[_-]?key|sig|signature)$/iu;
const BLOCKED_HOSTS = new Set([
	"metadata",
	"metadata.google.internal",
	"metadata.goog",
	"instance-data",
	"ip6-localhost",
	"ip6-loopback",
]);
const UNSUPPORTED_SEARCH_ERROR =
	/unsupported|not supported|does not support|doesn't support|unknown tool|invalid tool|invalid.*web_search|web_search.*not|tool_choice|unrecognized request argument|extra inputs are not permitted|no endpoints found|tools? (?:are |is )?not allowed|function calling.*not/iu;

const MAX_ERROR_CHARS = 300;

function isExplicitLoopbackHost(host: string): boolean {
	return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isBlockedSearchHost(host: string): boolean {
	return (
		BLOCKED_HOSTS.has(host) ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host.endsWith(".localhost") ||
		isPrivateOrReservedIp(host)
	);
}

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** Validates a search model's baseUrl against SSRF, plaintext remote HTTP, credentials, and secret query strings. */
export function validateSearchBaseUrl(rawUrl: unknown, reference: string): BaseUrlCheck {
	const value = text(rawUrl);
	if (!value) return { ok: false, reason: `model "${reference}" has no baseUrl configured` };
	if (hasControlChar(value)) {
		return { ok: false, reason: `model "${reference}" has an invalid baseUrl` };
	}
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return { ok: false, reason: `model "${reference}" has an invalid baseUrl` };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, reason: `model "${reference}" baseUrl must use http or https` };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, reason: `model "${reference}" baseUrl must not contain embedded credentials` };
	}
	if (parsed.hash || parsed.port === "0" || /(?:^|\/)\.\.(?:\/|$)/u.test(value.split(/[?#]/u)[0] ?? "")) {
		return { ok: false, reason: `model "${reference}" has an invalid baseUrl` };
	}
	const host = normalizeHostname(parsed.hostname);
	if (!host) return { ok: false, reason: `model "${reference}" has an invalid baseUrl` };
	if (!isExplicitLoopbackHost(host)) {
		if (isBlockedSearchHost(host)) {
			return {
				ok: false,
				reason: `model "${reference}" baseUrl must not target private, link-local, or cloud metadata hosts`,
			};
		}
		if (parsed.protocol !== "https:") {
			return { ok: false, reason: `model "${reference}" non-loopback baseUrl must use https` };
		}
	}
	for (const key of parsed.searchParams.keys()) {
		if (SECRET_QUERY_PARAM.test(key)) {
			return {
				ok: false,
				reason: `model "${reference}" baseUrl must not contain API key or secret query parameters`,
			};
		}
	}
	return { ok: true, url: parsed };
}

/** Strips bearer tokens, API keys, URL userinfo, JSON secret fields, and secret query parameters from error text. */
export function sanitizeSearchError(message: string): string {
	const preRedacted = message
		.replaceAll(/(https?:\/\/)[^\s/@]+@/giu, "$1[REDACTED]@")
		.replaceAll(
			/([?&](?:x-api-key|api[_-]?key|key|token|access[_-]?token|secret|client[_-]?secret|auth|authorization|password|passwd|credential|private[_-]?key|sig|signature)=)[^&#\s"'`,;]+/giu,
			"$1[REDACTED]",
		)
		.replaceAll(/\b(?:sk|xai)-[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED]")
		.replaceAll(/\bgsk_[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED]");
	const redacted = redactSecrets(preRedacted, undefined, "[REDACTED]", { highEntropy: false })
		.replaceAll(/\s+/gu, " ")
		.trim();
	if (redacted.length <= MAX_ERROR_CHARS) return redacted;
	return `${redacted.slice(0, MAX_ERROR_CHARS - 1)}…`;
}

export function isUnsupportedSearchError(message: string): boolean {
	return UNSUPPORTED_SEARCH_ERROR.test(message);
}

/** Every valid JSON object of an SSE stream (`data: {...}` lines) or of a plain JSON body. */
function jsonMessages(body: string): Json[] {
	const lines = body.trimStart().startsWith("{")
		? [body]
		: body.split("\n").filter((line) => line.startsWith("data:"));
	const messages: Json[] = [];
	for (const line of lines) {
		const data = line.replace(/^data:\s*/u, "").trim();
		if (!data.startsWith("{")) continue; // `[DONE]` and keep-alives
		try {
			messages.push(record(JSON.parse(data)));
		} catch {
			// Skip malformed SSE frames or truncated proxy chunks instead of crashing.
		}
	}
	return messages;
}

function addSource(found: Map<string, SearchSource>, item: Json): void {
	const url = text(item.url);
	if (!url || found.has(url)) return;
	const source: SearchSource = {
		title: text(item.title) ?? url,
		url,
		cited: false,
	};
	const snippet = text(item.snippet);
	const site = text(item.site_name) ?? text(item.site);
	const publishedAt = text(item.published_at) ?? text(item.date);
	if (snippet) source.snippet = snippet;
	if (site) source.site = site;
	if (publishedAt) source.publishedAt = publishedAt;
	found.set(url, source);
}

function applyCitations(
	found: Map<string, SearchSource>,
	cited: Map<string, string | undefined>,
): SearchSource[] {
	for (const [url, title] of cited) {
		const source = found.get(url);
		if (source) source.cited = true;
		else found.set(url, { title: title ?? url, url, cited: true });
	}
	return [...found.values()].sort((a, b) => Number(b.cited) - Number(a.cited));
}

function collectChatPartSources(
	part: Json,
	found: Map<string, SearchSource>,
	cited: Map<string, string | undefined>,
): void {
	for (const step of list(part.server_tool_calls))
		for (const call of list(record(step).calls))
			for (const source of list(record(call).sources)) addSource(found, record(source));
	for (const annotation of list(part.annotations)) {
		const citation = record(record(annotation).url_citation);
		const url = text(citation.url);
		if (url) cited.set(url, text(citation.title));
	}
}

function collectMessageLevelSources(
	message: Json,
	found: Map<string, SearchSource>,
	cited: Map<string, string | undefined>,
): void {
	for (const result of list(message.search_results)) addSource(found, record(result));
	for (const entry of list(message.citations)) {
		if (typeof entry === "string") {
			const url = text(entry);
			if (url) cited.set(url, undefined);
		} else {
			const item = record(entry);
			addSource(found, item);
			const url = text(item.url);
			if (url) cited.set(url, text(item.title));
		}
	}
}

function collectResponseOutputSources(
	output: unknown,
	found: Map<string, SearchSource>,
	cited: Map<string, string | undefined>,
): void {
	for (const rawItem of list(output)) {
		const item = record(rawItem);
		for (const source of list(record(item.action).sources)) addSource(found, record(source));
		for (const block of list(item.content))
			for (const annotation of list(record(block).annotations)) {
				const ann = record(annotation);
				if (ann.type !== "url_citation") continue;
				const url = text(ann.url);
				if (url) cited.set(url, text(ann.title));
			}
	}
}

/**
 * DeepSeek Chat Completions (api-docs.deepseek.com/guides/web_tools): declaring the server tool
 * `deepseek_web_search` with thinking off searches once and answers with citations. The last
 * chunk carries `server_tool_calls[].calls[].sources[]` and `annotations[].url_citation`.
 */
export const deepseekSearch: SearchAdapter = {
	id: "deepseek",
	label: "deepseek",
	payload(payload) {
		// `tool_choice` may not name the server tool (400); thinking on would run the slow deep search.
		const { tool_choice: _choice, ...rest } = payload;
		return { ...rest, tools: [{ type: "deepseek_web_search" }], thinking: { type: "disabled" } };
	},
	sources(body) {
		const found = new Map<string, SearchSource>();
		const cited = new Map<string, string | undefined>();
		for (const message of jsonMessages(body))
			for (const choice of list(message.choices)) {
				const part = { ...record(record(choice).message), ...record(record(choice).delta) };
				collectChatPartSources(part, found, cited);
			}
		return applyCitations(found, cited);
	},
};

/**
 * Generic OpenAI-compatible Chat Completions adapter for custom providers/proxies (e.g. `strata`,
 * LiteLLM, OpenRouter, Perplexity). Avoids DeepSeek-only payload fields and extracts citations
 * from standard `annotations[].url_citation`, `server_tool_calls`, `search_results`, and
 * `citations`.
 */
export const openaiCompatibleSearch: SearchAdapter = {
	id: "openai-completions",
	label: "openai-completions",
	payload(payload) {
		const { tool_choice: _choice, ...rest } = payload;
		return rest;
	},
	sources(body) {
		const found = new Map<string, SearchSource>();
		const cited = new Map<string, string | undefined>();
		for (const message of jsonMessages(body)) {
			collectMessageLevelSources(message, found, cited);
			for (const choice of list(message.choices)) {
				const part = { ...record(record(choice).message), ...record(record(choice).delta) };
				collectChatPartSources(part, found, cited);
			}
		}
		return applyCitations(found, cited);
	},
};

/** OpenAI Responses API adapter using `web_search_preview` and parsing `output[]` citations. */
export const openaiResponsesSearch: SearchAdapter = {
	id: "openai-responses",
	label: "openai-responses",
	payload(payload) {
		const { tool_choice: _choice, ...rest } = payload;
		return { ...rest, tools: [{ type: "web_search_preview" }] };
	},
	sources(body) {
		const found = new Map<string, SearchSource>();
		const cited = new Map<string, string | undefined>();
		for (const message of jsonMessages(body)) {
			collectResponseOutputSources(message.output, found, cited);
			collectResponseOutputSources(record(message.response).output, found, cited);
			if (message.item) collectResponseOutputSources([message.item], found, cited);
			const ann = record(message.annotation);
			if (ann.type === "url_citation") {
				const url = text(ann.url);
				if (url) cited.set(url, text(ann.title));
			}
		}
		return applyCitations(found, cited);
	},
};

/** Exact `provider:api` overrides take precedence over generic API-family adapters. */
const ADAPTERS: Readonly<Record<string, SearchAdapter>> = Object.freeze({
	"deepseek:openai-completions": deepseekSearch,
});

const OPENAI_RESPONSES_APIS = new Set([
	"openai-responses",
	"azure-openai-responses",
	"openai-codex-responses",
]);

export function searchAdapter(model: { provider: string; api: string }): SearchAdapter | undefined {
	const exact = ADAPTERS[`${model.provider}:${model.api}`];
	if (exact) return exact;
	if (model.api === "openai-completions") return openaiCompatibleSearch;
	if (OPENAI_RESPONSES_APIS.has(model.api)) return openaiResponsesSearch;
	return undefined;
}

export const SUPPORTED_SEARCH_PROVIDERS = Object.freeze([
	"deepseek",
	"openai-completions",
	"openai-responses",
]);

export const SEARCH_ALTERNATIVES = Object.freeze(["literature_search", "fetch_content"]);

type Settled = { ok: true; body: string } | { ok: false; error: unknown };

/** A fetch that enforces URL validation & manual redirects, hands pi-ai the response, and keeps a copy of every body for `sources`. */
export function captureBodies(base: typeof fetch, reference = "search-model") {
	const bodies: Promise<Settled>[] = [];
	const captured: typeof fetch = async (input, init) => {
		const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const checked = validateSearchBaseUrl(reqUrl, reference);
		if (!checked.ok) throw new Error(checked.reason);
		const response = await base(input, { ...init, redirect: "manual" });
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel().catch(() => undefined);
			throw new Error(`HTTP ${response.status} redirect refused`);
		}
		if (!response.body) return response;
		const [forPi, copy] = response.body.tee();
		bodies.push(
			new Response(copy).text().then(
				(body): Settled => ({ ok: true, body }),
				(error: unknown): Settled => ({ ok: false, error }),
			),
		);
		return new Response(forPi, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};
	/** The body of the last response (retries come first); throws when its copy failed. */
	const last = async () => {
		const settled = (await Promise.all(bodies)).at(-1);
		if (!settled) return "";
		if (!settled.ok) throw settled.error;
		return settled.body;
	};
	return { fetch: captured, last };
}
