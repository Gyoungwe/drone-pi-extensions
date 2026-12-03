/**
 * The search model behind `web_search` (owner decision D9): a Pi model that searches the web on
 * its provider's side. pi-ai has no web search option and drops the source fields, so each
 * provider needs a small adapter: `payload` turns its built-in search on through `onPayload`,
 * and `sources` reads the sources from a copy of the raw response taken through `fetch`.
 * Only DeepSeek is adapted (default model, owner decision E2).
 */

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
	payload(payload: Record<string, unknown>): Record<string, unknown>;
	sources(body: string): SearchSource[];
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Every JSON object of an SSE stream (`data: {...}` lines) or of a plain JSON body. */
function jsonMessages(body: string): Json[] {
	const lines = body.trimStart().startsWith("{")
		? [body]
		: body.split("\n").filter((line) => line.startsWith("data:"));
	const messages: Json[] = [];
	for (const line of lines) {
		const data = line.replace(/^data:\s*/u, "").trim();
		if (!data.startsWith("{")) continue; // `[DONE]` and keep-alives
		messages.push(record(JSON.parse(data)));
	}
	return messages;
}

/**
 * DeepSeek Chat Completions (api-docs.deepseek.com/guides/web_tools): declaring the server tool
 * `deepseek_web_search` with thinking off searches once and answers with citations. The last
 * chunk carries `server_tool_calls[].calls[].sources[]` and `annotations[].url_citation`.
 */
export const deepseekSearch: SearchAdapter = {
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
				for (const step of list(part.server_tool_calls))
					for (const call of list(record(step).calls))
						for (const source of list(record(call).sources)) {
							const item = record(source);
							const url = text(item.url);
							if (!url || found.has(url)) continue;
							found.set(url, {
								title: text(item.title) ?? url,
								url,
								snippet: text(item.snippet),
								site: text(item.site_name),
								publishedAt: text(item.published_at),
								cited: false,
							});
						}
				for (const annotation of list(part.annotations)) {
					const citation = record(record(annotation).url_citation);
					const url = text(citation.url);
					if (url) cited.set(url, text(citation.title));
				}
			}
		for (const [url, title] of cited) {
			const source = found.get(url);
			if (source) source.cited = true;
			else found.set(url, { title: title ?? url, url, cited: true });
		}
		return [...found.values()].sort((a, b) => Number(b.cited) - Number(a.cited));
	},
};

/** Adapters by `provider:api` of the resolved Pi model. */
const ADAPTERS: Readonly<Record<string, SearchAdapter>> = Object.freeze({
	"deepseek:openai-completions": deepseekSearch,
});

export function searchAdapter(model: { provider: string; api: string }): SearchAdapter | undefined {
	return ADAPTERS[`${model.provider}:${model.api}`];
}

export const SUPPORTED_SEARCH_PROVIDERS = Object.freeze(["deepseek"]);

type Settled = { ok: true; body: string } | { ok: false; error: unknown };

/** A fetch that hands pi-ai the response and keeps a copy of every body for `sources`. */
export function captureBodies(base: typeof fetch) {
	const bodies: Promise<Settled>[] = [];
	const captured: typeof fetch = async (input, init) => {
		const response = await base(input, init);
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
