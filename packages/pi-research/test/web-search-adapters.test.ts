import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	deepseekSearch,
	openaiCompatibleSearch,
	openaiResponsesSearch,
	sanitizeSearchError,
	searchAdapter,
	validateSearchBaseUrl,
} from "../src/web/search-model.js";
import { type SearchModelContext, webSearch } from "../src/web/web-search.js";
import { loopback } from "./loopback.js";

function openAiCitedStream(answer: string): string {
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "qwen4-35b-a3b-biosci", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	return [
		chunk({ role: "assistant", content: answer }, null),
		chunk(
			{
				annotations: [
					{
						type: "url_citation",
						url_citation: { url: "https://bio.example/study", title: "BioSci Study" },
					},
				],
			},
			"stop",
		),
		"data: [DONE]\n\n",
	].join("");
}

function plainTextStream(answer: string): string {
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "c3", object: "chat.completion.chunk", created: 1, model: "qwen4-35b-a3b-biosci", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	return [chunk({ role: "assistant", content: answer }, null), chunk({}, "stop"), "data: [DONE]\n\n"].join(
		"",
	);
}

function responsesStream(answer: string): string {
	const ev = (type: string, data: object) => `data: ${JSON.stringify({ type, ...data })}\n\n`;
	const msgItem = {
		type: "message",
		id: "msg_1",
		role: "assistant",
		status: "completed",
		content: [
			{
				type: "output_text",
				text: answer,
				annotations: [{ type: "url_citation", url: "https://resp.example/cited", title: "Cited Ref" }],
			},
		],
	};
	return [
		ev("response.output_item.added", { output_index: 0, item: { ...msgItem, content: [] } }),
		ev("response.content_part.added", {
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		}),
		ev("response.output_text.delta", { output_index: 0, content_index: 0, delta: answer }),
		ev("response.output_text.done", { output_index: 0, content_index: 0, text: answer }),
		ev("response.output_item.done", { output_index: 0, item: msgItem }),
		ev("response.completed", {
			response: {
				id: "r1",
				status: "completed",
				output: [
					{
						type: "web_search_call",
						id: "ws1",
						status: "completed",
						action: {
							sources: [
								{ url: "https://resp.example/cited", title: "Cited Ref", snippet: "primary" },
								{ url: "https://resp.example/other", title: "Other Ref", snippet: "secondary" },
							],
						},
					},
					msgItem,
				],
				usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
			},
		}),
	].join("");
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

type Request = { path?: string; auth?: string; payload: Record<string, unknown> };
type Mode = "cited" | "plain" | "unsupported" | "secret-error" | "responses";

async function registryIn(agentDir: string, providers: Record<string, unknown>) {
	const modelsPath = join(agentDir, "models.json");
	await writeFile(modelsPath, JSON.stringify({ providers }));
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath,
		modelsStorePath: join(agentDir, "models-store.json"),
	});
	return new ModelRegistry(runtime);
}

function startCustomStandIn(mode: { current: Mode }, requests: Request[]) {
	return loopback(async (request, response) => {
		requests.push({
			path: request.url,
			auth: request.headers.authorization,
			payload: await body(request),
		});
		if (mode.current === "unsupported") {
			response.writeHead(400, { "content-type": "application/json" });
			response.end(
				JSON.stringify({ error: { message: "This model does not support web_search_preview tool" } }),
			);
			return;
		}
		if (mode.current === "secret-error") {
			response.writeHead(401, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					error: {
						message:
							"Invalid token Bearer strata-secret-token-999 for https://user:pw99@proxy.example/v1?api_key=sk-proj-secret123456",
					},
				}),
			);
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		if (mode.current === "plain") {
			response.end(plainTextStream("Answer from memory with no citations."));
		} else if (mode.current === "responses") {
			response.end(responsesStream("Responses API grounded answer."));
		} else {
			response.end(openAiCitedStream("BioSci study reports 42% improvement."));
		}
	});
}

async function createStrataHarness() {
	const requests: Request[] = [];
	const mode = { current: "cited" as Mode };
	const standIn = await startCustomStandIn(mode, requests);
	const agentDir = await mkdtemp(join(tmpdir(), "I580-w1c-"));
	const registry = await registryIn(agentDir, {
		strata: {
			baseUrl: standIn.url,
			api: "openai-completions",
			apiKey: "strata-test-key",
			models: [{ id: "qwen4-35b-a3b-biosci", name: "Qwen4 35B BioSci" }],
		},
		"strata-resp": {
			baseUrl: standIn.url,
			api: "openai-responses",
			apiKey: "strata-resp-key",
			models: [{ id: "qwen4-resp", name: "Qwen4 Responses" }],
		},
	});
	return {
		standIn,
		agentDir,
		registry,
		requests,
		mode,
		close: async () => {
			await standIn.close();
			await rm(agentDir, { recursive: true, force: true });
		},
	};
}

describe("web_search with custom OpenAI-compatible provider (strata/qwen4-35b-a3b-biosci)", () => {
	let harness: Awaited<ReturnType<typeof createStrataHarness>>;

	beforeAll(async () => {
		harness = await createStrataHarness();
	});
	afterAll(async () => {
		await harness.close();
	});

	it("uses the generic openai-completions adapter without DeepSeek-only fields and extracts citations", async () => {
		harness.mode.current = "cited";
		harness.requests.length = 0;
		const result = await webSearch({ query: "crispr prime editing" }, "strata/qwen4-35b-a3b-biosci", {
			modelRegistry: harness.registry,
		});
		expect(harness.requests).toHaveLength(1);
		expect(harness.requests[0].path).toBe("/chat/completions");
		expect(harness.requests[0].auth).toBe("Bearer strata-test-key");
		expect(harness.requests[0].payload).not.toHaveProperty("tools");
		expect(harness.requests[0].payload).not.toHaveProperty("thinking");
		expect(result.details).toEqual({
			v: 1,
			status: "ok",
			searchModel: "strata/qwen4-35b-a3b-biosci",
			searches: [
				{
					query: "crispr prime editing",
					answer: "BioSci study reports 42% improvement.",
					results: [{ title: "BioSci Study", url: "https://bio.example/study", cited: true }],
				},
			],
		});
		expect(result.content[0].text).not.toContain("strata-test-key");
	});

	it("degrades clearly to unsupported when custom OpenAI-compatible model answers without sources", async () => {
		harness.mode.current = "plain";
		const result = await webSearch({ query: "latest preprint" }, "strata/qwen4-35b-a3b-biosci", {
			modelRegistry: harness.registry,
		});
		expect(result.details).toMatchObject({
			v: 1,
			status: "unsupported",
			searchModel: "strata/qwen4-35b-a3b-biosci",
			adapter: "openai-completions",
			reason: expect.stringContaining("strata/qwen4-35b-a3b-biosci"),
			fix: expect.stringContaining("literature_search"),
			alternatives: ["literature_search", "fetch_content"],
		});
		expect(result.content[0].text).not.toContain("not-configured");
		expect(result.content[0].text).toContain("deepseek/deepseek-flash");
	});
});

describe("web_search openai-responses adapter and secret-redacted upstream errors", () => {
	let harness: Awaited<ReturnType<typeof createStrataHarness>>;

	beforeAll(async () => {
		harness = await createStrataHarness();
	});
	afterAll(async () => {
		await harness.close();
	});

	it("supports openai-responses models with web_search_preview and degrades on tool rejection", async () => {
		harness.mode.current = "responses";
		harness.requests.length = 0;
		const okResult = await webSearch({ query: "cell atlas" }, "strata-resp/qwen4-resp", {
			modelRegistry: harness.registry,
		});
		expect(harness.requests[0].path).toBe("/responses");
		expect(harness.requests[0].payload).toMatchObject({ tools: [{ type: "web_search_preview" }] });
		expect(okResult.details).toEqual({
			v: 1,
			status: "ok",
			searchModel: "strata-resp/qwen4-resp",
			searches: [
				{
					query: "cell atlas",
					answer: "Responses API grounded answer.",
					results: [
						{ title: "Cited Ref", url: "https://resp.example/cited", snippet: "primary", cited: true },
						{ title: "Other Ref", url: "https://resp.example/other", snippet: "secondary", cited: false },
					],
				},
			],
		});

		harness.mode.current = "unsupported";
		const fallback = await webSearch({ query: "cell atlas" }, "strata-resp/qwen4-resp", {
			modelRegistry: harness.registry,
		});
		expect(fallback.details).toMatchObject({
			v: 1,
			status: "unsupported",
			searchModel: "strata-resp/qwen4-resp",
			adapter: "openai-responses",
			reason: expect.stringContaining("does not support web search"),
			alternatives: ["literature_search", "fetch_content"],
		});
	});

	it("degrades to unavailable on upstream error and redacts all leaked secrets", async () => {
		harness.mode.current = "secret-error";
		const result = await webSearch({ query: "protein folding" }, "strata/qwen4-35b-a3b-biosci", {
			modelRegistry: harness.registry,
		});
		expect(result.details).toMatchObject({
			v: 1,
			status: "unavailable",
			searchModel: "strata/qwen4-35b-a3b-biosci",
			adapter: "openai-completions",
			alternatives: ["literature_search", "fetch_content"],
		});
		const text = result.content[0].text;
		expect(text).toContain("[REDACTED]");
		expect(text).not.toContain("strata-secret-token-999");
		expect(text).not.toContain("pw99");
		expect(text).not.toContain("sk-proj-secret123456");
		expect(text).not.toContain("strata-test-key");
	});
});

describe("adapter selection, parsing, and network error degradation", () => {
	it("degrades network errors gracefully without leaking keys", async () => {
		const context: SearchModelContext = {
			modelRegistry: {
				find: () =>
					({
						provider: "strata",
						api: "openai-completions",
						id: "m",
						baseUrl: "http://127.0.0.1:9/v1",
					}) as Model<Api>,
				hasConfiguredAuth: () => true,
				complete: async () => {
					throw new Error("connect ECONNREFUSED; apiKey=sk-leak-99999999");
				},
			},
		};
		const result = await webSearch({ query: "q" }, "strata/m", context);
		expect(result.details).toMatchObject({
			status: "unavailable",
			searchModel: "strata/m",
			reason: expect.stringContaining("ECONNREFUSED"),
			alternatives: ["literature_search", "fetch_content"],
		});
		expect(result.content[0].text).not.toContain("sk-leak-99999999");
	});

	it("selects exact DeepSeek adapter, generic openai-completions, and openai-responses", () => {
		expect(searchAdapter({ provider: "deepseek", api: "openai-completions" })).toBe(deepseekSearch);
		expect(searchAdapter({ provider: "strata", api: "openai-completions" })).toBe(openaiCompatibleSearch);
		expect(searchAdapter({ provider: "openai", api: "openai-responses" })).toBe(openaiResponsesSearch);
		expect(searchAdapter({ provider: "azure", api: "azure-openai-responses" })).toBe(openaiResponsesSearch);
		expect(searchAdapter({ provider: "anthropic", api: "anthropic-messages" })).toBeUndefined();
	});

	it("skips malformed SSE frames and parses Perplexity-style citations and search_results", () => {
		const sse = [
			"data: {not-valid-json}",
			`data: ${JSON.stringify({
				citations: ["https://cited.example/a"],
				search_results: [
					{ url: "https://cited.example/a", title: "A", snippet: "sa", date: "2026-01-01" },
					{ url: "https://other.example/b", title: "B", snippet: "sb" },
				],
			})}`,
			"data: [DONE]",
		].join("\n");
		expect(openaiCompatibleSearch.sources(sse)).toEqual([
			{ title: "A", url: "https://cited.example/a", snippet: "sa", publishedAt: "2026-01-01", cited: true },
			{ title: "B", url: "https://other.example/b", snippet: "sb", cited: false },
		]);
	});

	it("validates baseUrl and sanitizes secrets", () => {
		expect(validateSearchBaseUrl("http://127.0.0.1:8080/v1", "strata/m").ok).toBe(true);
		expect(validateSearchBaseUrl("ftp://example.com", "strata/m").ok).toBe(false);
		expect(sanitizeSearchError("Bearer tok123 sk-abcdef123456 x-api-key: k1")).toBe(
			"Bearer [REDACTED] [REDACTED] x-api-key: [REDACTED]",
		);
	});
});
