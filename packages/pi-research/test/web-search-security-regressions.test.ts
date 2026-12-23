import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { sanitizeSearchError, validateSearchBaseUrl } from "../src/web/search-model.js";
import { webSearch } from "../src/web/web-search.js";
import { loopback } from "./loopback.js";

describe("web_search SSRF, redirect, and secret redaction security regressions", () => {
	it.each([
		["http://169.254.169.254/latest/meta-data", "private, link-local, or cloud metadata"],
		["https://169.254.169.254/v1", "private, link-local, or cloud metadata"],
		["http://[::ffff:169.254.169.254]/v1", "private, link-local, or cloud metadata"],
		["http://[::ffff:127.0.0.1]/v1", "private, link-local, or cloud metadata"],
		["http://[::ffff:10.0.0.1]/v1", "private, link-local, or cloud metadata"],
		["http://[fe80::1]/v1", "private, link-local, or cloud metadata"],
		["http://[fd00:ec2::254]/latest/meta-data", "private, link-local, or cloud metadata"],
		["http://[fc00::1]/v1", "private, link-local, or cloud metadata"],
		["http://10.0.0.1/v1", "private, link-local, or cloud metadata"],
		["https://172.16.0.1/v1", "private, link-local, or cloud metadata"],
		["https://192.168.1.1/v1", "private, link-local, or cloud metadata"],
		["https://100.100.100.200/latest/meta-data", "private, link-local, or cloud metadata"],
		["http://0.0.0.0/v1", "private, link-local, or cloud metadata"],
		["http://[::]/v1", "private, link-local, or cloud metadata"],
		["http://metadata.google.internal/computeMetadata/v1", "private, link-local, or cloud metadata"],
		["https://metadata.goog/v1", "private, link-local, or cloud metadata"],
		["https://printer.local/v1", "private, link-local, or cloud metadata"],
		["http://api.deepseek.com/v1", "non-loopback baseUrl must use https"],
		["https://api.deepseek.com:0/v1", "invalid baseUrl"],
		["https://api.deepseek.com/v1#frag", "invalid baseUrl"],
		["https://api.deepseek.com/v1/../admin", "invalid baseUrl"],
		["https://api.deepseek.com/v1/%2e%2e/admin", "invalid baseUrl"],
		["https://api.deepseek.com/v1/%2E%2E/admin", "invalid baseUrl"],
		["https://api.deepseek.com/v1/.%2e/admin", "invalid baseUrl"],
		["https://api.deepseek.com/v1/%2e./admin", "invalid baseUrl"],
		["https://api.deepseek.com/v1/%252e%252e/admin", "invalid baseUrl"],
		["https://api.deepseek.com/v1/..%2fadmin", "invalid baseUrl"],
		["https://api.deepseek.com/v1/..%5cadmin", "invalid baseUrl"],
		["https://api.deepseek.com/v1/%2e/admin", "invalid baseUrl"],
		["https://api.deepseek.com/v1\\..\\admin", "invalid baseUrl"],
		["https://api.deepseek.com\\..\\admin", "invalid baseUrl"],
		["https://api.deepseek.com/v1\\admin", "invalid baseUrl"],
		["https://token-only@proxy.example/v1", "embedded credentials"],
		["https://proxy.example/v1?client_secret=s123", "secret query parameters"],
	])("rejects unsafe baseUrl %s", (rawUrl, expected) => {
		const res = validateSearchBaseUrl(rawUrl, "strata/m");
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.reason).toContain(expected);
			expect(res.reason).not.toContain(rawUrl);
		}
	});

	it("allows public https endpoints and explicit loopback proxies", () => {
		for (const safe of [
			"https://api.deepseek.com/v1",
			"https://proxy.example/v1?api-version=2024-06-01",
			"http://127.0.0.1:8080/v1",
			"http://localhost:11434/v1",
			"http://[::1]:8080/v1",
		]) {
			expect(validateSearchBaseUrl(safe, "strata/m").ok, safe).toBe(true);
		}
	});
});

async function makeSearchRegistry(agentDir: string, id: string, baseUrl: string) {
	const modelsPath = join(agentDir, `models-${id}.json`);
	await writeFile(
		modelsPath,
		JSON.stringify({
			providers: {
				strata: {
					baseUrl,
					api: "openai-completions",
					apiKey: "top-secret-bearer",
					models: [{ id: "m", name: "M" }],
				},
			},
		}),
	);
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, `auth-${id}.json`),
		modelsPath,
		modelsStorePath: join(agentDir, `store-${id}.json`),
	});
	return new ModelRegistry(runtime);
}

describe("web_search redirect refusal and secret redaction regressions", () => {
	it("refuses 3xx redirects so upstream endpoints cannot redirect to metadata or internal targets", async () => {
		let metadataHits = 0;
		const metadataTarget = await loopback((_req, res) => {
			metadataHits += 1;
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("SECRET_METADATA_CREDS");
		});
		const redirector = await loopback((_req, res) => {
			res.writeHead(307, { location: `${metadataTarget.url}/latest/meta-data?token=leak123` });
			res.end();
		});
		const agentDir = await mkdtemp(join(tmpdir(), "i580-w1c-redir-"));
		try {
			const modelsPath = join(agentDir, "models.json");
			await writeFile(
				modelsPath,
				JSON.stringify({
					providers: {
						strata: {
							baseUrl: redirector.url,
							api: "openai-completions",
							apiKey: "strata-redir-secret-key",
							models: [{ id: "m", name: "M" }],
						},
					},
				}),
			);
			const runtime = await ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath,
				modelsStorePath: join(agentDir, "models-store.json"),
			});
			const registry = new ModelRegistry(runtime);
			const result = await webSearch({ query: "test" }, "strata/m", { modelRegistry: registry });
			expect(metadataHits).toBe(0);
			expect(result.details).toMatchObject({
				status: "unavailable",
				searchModel: "strata/m",
				reason: expect.stringMatching(/redirect refused/i),
			});
			expect(result.content[0].text).not.toContain("SECRET_METADATA_CREDS");
			expect(result.content[0].text).not.toContain("strata-redir-secret-key");
			expect(result.content[0].text).not.toContain("leak123");
		} finally {
			await redirector.close();
			await metadataTarget.close();
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("redacts single-token URL userinfo, JSON-quoted and escaped-JSON secret fields, Groq gsk_ keys, and JWTs", () => {
		const raw = [
			"failed https://my-secret-tok@proxy.example/v1",
			'{"error":{"api_key":"strata-json-secret-99","token":"tok-val-88"}}',
			'401: {"metadata":{"raw":"{\\"api_key\\":\\"strata-escaped-secret-777\\",\\"token\\":\\"tok-escaped-888\\",\\"authorization\\":\\"Bearer esc-bearer-999\\"}"}}',
			'double: {\\\\"api_key\\\\":\\\\"deep-escaped-42\\\\"}',
			"key=gsk_live_secret1234567890",
			"jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig1234567890",
		].join(" ");
		const safe = sanitizeSearchError(raw);
		expect(safe).not.toContain("my-secret-tok");
		expect(safe).not.toContain("strata-json-secret-99");
		expect(safe).not.toContain("tok-val-88");
		expect(safe).not.toContain("strata-escaped-secret-777");
		expect(safe).not.toContain("tok-escaped-888");
		expect(safe).not.toContain("esc-bearer-999");
		expect(safe).not.toContain("deep-escaped-42");
		expect(safe).not.toContain("gsk_live_secret1234567890");
		expect(safe).not.toContain("eyJhbGciOiJIUzI1NiJ9");
		expect(safe).toContain("[REDACTED]");
	});
});

describe("web_search F1/F2 e2e regressions", () => {
	it("F1 e2e: blocks encoded traversal before sending Bearer token", async () => {
		let hits = 0;
		const server = await loopback((_req, res) => {
			hits += 1;
			res.writeHead(200).end("should-never-hit");
		});
		const agentDir = await mkdtemp(join(tmpdir(), "i580-w1c-f1-"));
		try {
			const reg = await makeSearchRegistry(agentDir, "trav", `${server.url}/a/v1/%2e%2e/%2e%2e/admin`);
			const res = await webSearch({ query: "hello" }, "strata/m", { modelRegistry: reg });
			expect(hits).toBe(0);
			expect(res.details).toMatchObject({
				status: "not-configured",
				reason: expect.stringMatching(/invalid baseUrl/i),
			});
			expect(res.content[0].text).not.toContain("top-secret-bearer");
		} finally {
			await server.close();
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("F2 e2e: redacts escaped JSON secrets inside HTTP 401 provider error bodies", async () => {
		const raw = JSON.stringify({
			api_key: "strata-e2e-escaped-777",
			token: "tok-e2e-escaped-888",
			authorization: "Bearer e2e-bearer-999",
		});
		const server = await loopback((_req, res) => {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Upstream rejected", metadata: { raw } } }));
		});
		const agentDir = await mkdtemp(join(tmpdir(), "i580-w1c-f2-"));
		try {
			const reg = await makeSearchRegistry(agentDir, "err", `${server.url}/v1`);
			const res = await webSearch({ query: "hello" }, "strata/m", { modelRegistry: reg });
			const combined = `${res.content[0].text} ${JSON.stringify(res.details)}`;
			expect(combined).not.toContain("strata-e2e-escaped-777");
			expect(combined).not.toContain("tok-e2e-escaped-888");
			expect(combined).not.toContain("e2e-bearer-999");
			expect(combined).not.toContain("top-secret-bearer");
			expect(combined).toContain("[REDACTED]");
		} finally {
			await server.close();
			await rm(agentDir, { recursive: true, force: true });
		}
	});
});
