import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_SEARCH_MODEL, researchConfig } from "../src/config.js";
import { deepseekSearch } from "../src/web/search-model.js";
import { type SearchModelContext, searchPrompt, webSearch } from "../src/web/web-search.js";
import { loopback } from "./loopback.js";

const SOURCES = [
	{
		type: "url",
		url: "https://stats.example/iceland",
		title: "Statistics Iceland",
		snippet: "394,000 in 2026",
		site_name: "Stats",
	},
	{ type: "url", url: "https://news.example/pop", title: "Population news", snippet: "older figure" },
];

/** A DeepSeek Chat Completions stream as api-docs.deepseek.com/guides/web_tools documents it. */
function deepseekStream(answer: string): string {
	const chunk = (delta: object, finish: string | null, extra: object = {}) =>
		`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "deepseek-flash", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
	return [
		chunk({ role: "assistant", content: answer }, null),
		chunk(
			{
				server_tool_calls: [
					{
						index: 0,
						calls: [
							{
								index: 0,
								id: "s1",
								type: "deepseek_web_search",
								kind: "search",
								action: { type: "search", queries: ["iceland population"] },
								status: "completed",
								sources: SOURCES,
							},
						],
					},
				],
				annotations: [
					{
						type: "url_citation",
						url_citation: {
							url: "https://news.example/pop",
							title: "Population news",
							start_index: 0,
							end_index: 5,
						},
					},
				],
			},
			"stop",
			{ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
		),
		"data: [DONE]\n\n",
	].join("");
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

type Request = { path?: string; auth?: string; payload: Record<string, unknown> };

/** Pi's real model runtime in a temporary agent directory; never the user's ~/.pi. */
async function registryIn(agentDir: string, deepseekBaseUrl?: string) {
	let modelsPath: string | null = null;
	if (deepseekBaseUrl) {
		modelsPath = join(agentDir, "models.json");
		const providers = { deepseek: { baseUrl: deepseekBaseUrl, apiKey: "test-key" } };
		await writeFile(modelsPath, JSON.stringify({ providers }));
	}
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath,
		modelsStorePath: join(agentDir, "models-store.json"),
	});
	return new ModelRegistry(runtime);
}

/** A loopback server that answers every request like DeepSeek's search-enabled stream. */
function startDeepseekStandIn(requests: Request[]) {
	return loopback(async (request, response) => {
		requests.push({ path: request.url, auth: request.headers.authorization, payload: await body(request) });
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(deepseekStream("Iceland has about 394,000 people."));
	});
}

const FILTERED_PROMPT =
	"Search the web for: iceland population\nOnly use results published within the last year.\nOnly use results from: stats.example.\nExclude results from: spam.example.";
const EXPECTED_SEARCH = {
	query: "iceland population",
	answer: "Iceland has about 394,000 people.",
	results: [
		{ title: "Population news", url: "https://news.example/pop", snippet: "older figure", cited: true },
		{
			title: "Statistics Iceland",
			url: "https://stats.example/iceland",
			snippet: "394,000 in 2026",
			site: "Stats",
			cited: false,
		},
	],
};

describe("web_search through Pi's real model registry and a local DeepSeek stand-in", () => {
	let standIn: Awaited<ReturnType<typeof loopback>>;
	let agentDir: string;
	let registry: ModelRegistry;
	const requests: Request[] = [];

	beforeAll(async () => {
		standIn = await startDeepseekStandIn(requests);
		agentDir = await mkdtemp(join(tmpdir(), "T768f-agent-"));
		registry = await registryIn(agentDir, standIn.url);
	});
	afterAll(async () => {
		await standIn.close();
		await rm(agentDir, { recursive: true, force: true });
	});

	it("turns DeepSeek's server search on, sends only the query and returns the cited sources", async () => {
		const params = {
			query: "iceland population",
			recencyFilter: "year" as const,
			domainFilter: ["stats.example", "-spam.example"],
		};
		const result = await webSearch(params, DEFAULT_SEARCH_MODEL, { modelRegistry: registry });
		expect(requests).toHaveLength(1);
		const [{ path, auth, payload }] = requests;
		expect(path).toBe("/chat/completions");
		expect(auth).toBe("Bearer test-key");
		expect(payload).toMatchObject({
			model: "deepseek-flash",
			tools: [{ type: "deepseek_web_search" }],
			thinking: { type: "disabled" },
		});
		expect(payload).not.toHaveProperty("tool_choice");
		const messages = payload.messages as { role: string; content: unknown }[];
		expect(messages.filter((message) => message.role === "user")).toEqual([
			{ role: "user", content: FILTERED_PROMPT },
		]);
		expect(result.details).toEqual({
			v: 1,
			status: "ok",
			searchModel: "deepseek/deepseek-flash",
			searches: [EXPECTED_SEARCH],
		});
	});

	it("searches each query on its own and keeps numResults sources", async () => {
		const before = requests.length;
		const result = await webSearch({ queries: ["a", "b", "a"], numResults: 1 }, DEFAULT_SEARCH_MODEL, {
			modelRegistry: registry,
		});
		expect(requests.length - before).toBe(2);
		expect(result.details).toMatchObject({
			searches: [
				{ query: "a", results: [expect.anything()] },
				{ query: "b", results: [expect.anything()] },
			],
		});
	});
});

it("reports not-configured when Pi has no DeepSeek credentials", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "T768f-empty-"));
	const previous = process.env.DEEPSEEK_API_KEY;
	delete process.env.DEEPSEEK_API_KEY;
	try {
		const modelRegistry = await registryIn(agentDir);
		const result = await webSearch({ query: "x" }, DEFAULT_SEARCH_MODEL, { modelRegistry });
		expect(result.details).toMatchObject({
			status: "not-configured",
			reason: expect.stringContaining("no credentials"),
			alternatives: ["literature_search", "fetch_content"],
		});
	} finally {
		if (previous !== undefined) process.env.DEEPSEEK_API_KEY = previous;
		await rm(agentDir, { recursive: true, force: true });
	}
});

describe("web_search without a usable search model", () => {
	const model = (provider: string, api: string, baseUrl?: string) =>
		({ provider, api, id: "m", baseUrl }) as Model<Api>;
	const ctx = (
		found: Model<Api> | undefined,
		auth = true,
		complete: SearchModelContext["modelRegistry"]["complete"] = () => {
			throw new Error("must not call a model");
		},
	): SearchModelContext => ({
		modelRegistry: {
			find: () => found,
			hasConfiguredAuth: () => auth,
			complete,
		},
	});

	it.each([
		["openai/gpt", ctx(undefined), "Pi has no model openai/gpt"],
		[
			"no-slash",
			ctx(model("deepseek", "openai-completions", "https://api.deepseek.com")),
			"not a provider/model reference",
		],
		[
			"anthropic/m",
			ctx(model("anthropic", "anthropic-messages", "https://api.anthropic.com")),
			"no web search adapter; supported: deepseek, openai-completions, openai-responses",
		],
		[
			"deepseek/m",
			ctx(model("deepseek", "openai-completions", "https://api.deepseek.com"), false),
			"no credentials",
		],
		["strata/qwen4-35b-a3b-biosci", ctx(model("strata", "openai-completions", "")), "no baseUrl configured"],
		[
			"strata/qwen4-35b-a3b-biosci",
			ctx(model("strata", "openai-completions", "https://user:pw-leak@proxy.example/v1")),
			"embedded credentials",
		],
		[
			"strata/qwen4-35b-a3b-biosci",
			ctx(model("strata", "openai-completions", "https://proxy.example/v1?api_key=sk-1234567890")),
			"secret query parameters",
		],
	])("%s → not-configured", async (reference, context, reason) => {
		const result = await webSearch({ query: "q" }, reference, context);
		expect(result.details).toMatchObject({
			status: "not-configured",
			searchModel: reference,
			reason: expect.stringContaining(reason),
			alternatives: ["literature_search", "fetch_content"],
		});
		expect(result.content[0].text).toContain("not-configured");
		expect(result.content[0].text).not.toContain("pw-leak");
		expect(result.content[0].text).not.toContain("sk-1234567890");
	});

	it("rejects a call without any query", async () => {
		await expect(webSearch({ queries: [" "] }, DEFAULT_SEARCH_MODEL, ctx(undefined))).rejects.toThrow(
			/query/,
		);
	});
});

describe("search model settings and deepseek parser", () => {
	it("takes PI_RESEARCH_SEARCH_MODEL over settings over the deepseek default", () => {
		expect(researchConfig({}, {}).searchModel).toBe("deepseek/deepseek-flash");
		const settings = { "pi-research": { searchModel: "openai/gpt-5" } };
		expect(researchConfig(settings, {}).searchModel).toBe("openai/gpt-5");
		expect(researchConfig(settings, { PI_RESEARCH_SEARCH_MODEL: "deepseek/x" }).searchModel).toBe(
			"deepseek/x",
		);
	});

	it("builds the prompt from the query and filters only", () => {
		expect(searchPrompt("q", {})).toBe("Search the web for: q");
	});

	it("reads sources from a non-streaming body too and drops duplicates", () => {
		const message = {
			choices: [{ message: { server_tool_calls: [{ calls: [{ sources: [...SOURCES, SOURCES[0]] }] }] } }],
		};
		expect(deepseekSearch.sources(JSON.stringify(message)).map((item) => item.url)).toEqual([
			"https://stats.example/iceland",
			"https://news.example/pop",
		]);
	});
});
