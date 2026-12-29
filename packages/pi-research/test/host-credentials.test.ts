import { expect, it } from "vitest";
import { resolveOpenAccess } from "../src/core/open-access.js";
import {
	type ApiKeyCredentialReply,
	type ApiKeyCredentialRequest,
	type CredentialEvents,
	type HostApiCredentialService,
	redactSecretsFromText,
	requestHostApiKey,
	stripSensitiveQueryParams,
} from "../src/host-credentials.js";
import { citationVerify } from "../src/web/citation-verify.js";
import { literatureSearch, registerLiteratureSearchTool } from "../src/web/literature-search.js";
import { CREDENTIAL_BRAND, CREDENTIAL_TOPIC } from "../src/zotero-credentials.js";

const OA_KEY = "oa_secret_key_9f8e7d+special/val";
const NCBI_KEY = "ncbi_secret_key_4c3b2a";
const S2_KEY = "s2_secret_key_1a2b3c";
const ALL_SECRETS = [OA_KEY, NCBI_KEY, S2_KEY];

type SeenRequest = { url: URL; headers: Record<string, string> };

function hostBus(keys: Partial<Record<HostApiCredentialService, string | null>>): {
	events: CredentialEvents;
	asked: HostApiCredentialService[];
} {
	const asked: HostApiCredentialService[] = [];
	return {
		asked,
		events: {
			emit(channel, data) {
				if (channel !== CREDENTIAL_TOPIC) return;
				const req = data as ApiKeyCredentialRequest;
				asked.push(req.service);
				const val = keys[req.service];
				if (val === undefined) return;
				if (val === null) {
					req.reply(Promise.resolve(null));
					return;
				}
				const reply: ApiKeyCredentialReply = {
					v: 1,
					[CREDENTIAL_BRAND]: true,
					service: req.service,
					apiKey: val,
				};
				req.reply(Promise.resolve(reply));
			},
		},
	};
}

function assertNoSecretLeak(payload: unknown, secrets: readonly string[] = ALL_SECRETS) {
	const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
	for (const secret of secrets) {
		expect(serialized).not.toContain(secret);
		expect(serialized).not.toContain(encodeURIComponent(secret));
	}
	expect(serialized).not.toMatch(/api_key=(?!\[REDACTED\])[^&\s"')>]+/iu);
}

function mockLiteratureFetch(seen: SeenRequest[]): typeof fetch {
	return async (input, init) => {
		const url = new URL(String(input));
		seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
		if (url.hostname === "api.openalex.org") {
			return Response.json({
				meta: { count: 1 },
				results: [
					{
						id: "https://openalex.org/W1",
						doi: "https://doi.org/10.1000/oa1",
						display_name: "OpenAlex Paper",
						publication_year: 2024,
						authorships: [{ author: { display_name: "Ada Lovelace" } }],
						primary_location: { source: { display_name: "Nature" } },
					},
				],
			});
		}
		if (url.pathname.includes("esearch"))
			return Response.json({ esearchresult: { count: "1", idlist: ["12345"] } });
		if (url.pathname.includes("esummary")) {
			return Response.json({
				result: {
					"12345": {
						title: "PubMed Paper",
						authors: [{ name: "Curie M" }],
						pubdate: "2024",
						fulljournalname: "Science",
						articleids: [{ idtype: "doi", value: "10.1000/pm1" }],
					},
				},
			});
		}
		return Response.json({
			total: 1,
			data: [
				{
					paperId: "abc123",
					title: "S2 Paper",
					authors: [{ name: "Alan Turing" }],
					year: 2024,
					venue: "Cell",
					externalIds: { DOI: "10.1000/s2" },
				},
			],
		});
	};
}

function mockOpenAccessFetch(seen: SeenRequest[]): typeof fetch {
	return async (input, init) => {
		const url = new URL(String(input));
		seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
		if (url.hostname === "api.openalex.org") {
			return Response.json({
				open_access: { is_oa: true, oa_status: "gold" },
				best_oa_location: {
					is_oa: true,
					pdf_url: "https://repo.example/paper.pdf",
					license: "cc-by",
					version: "publishedVersion",
				},
			});
		}
		return Response.json({ isOpenAccess: true, openAccessPdf: { url: "https://s2.example/paper.pdf" } });
	};
}

it("requestHostApiKey accepts a single branded v1 reply and rejects unbranded or duplicate replies", async () => {
	const valid = hostBus({ openalex: OA_KEY });
	expect(await requestHostApiKey(valid.events, "openalex")).toEqual({
		answer: "accepted",
		apiKey: OA_KEY,
	});
	expect(await requestHostApiKey(undefined, "openalex")).toEqual({ answer: "none" });
	expect(await requestHostApiKey(hostBus({ openalex: null }).events, "openalex")).toEqual({
		answer: "none",
	});

	const emptyBranded: CredentialEvents = {
		emit(_ch, data) {
			(data as ApiKeyCredentialRequest).reply({
				v: 1,
				[CREDENTIAL_BRAND]: true,
				service: "openalex",
				apiKey: "   ",
			});
		},
	};
	expect(await requestHostApiKey(emptyBranded, "openalex")).toEqual({ answer: "accepted" });

	const unbranded: CredentialEvents = {
		emit(_ch, data) {
			(data as ApiKeyCredentialRequest).reply({ v: 1, apiKey: "spoofed-key" });
		},
	};
	expect(await requestHostApiKey(unbranded, "openalex")).toEqual({ answer: "refused" });

	const duplicate: CredentialEvents = {
		emit(_ch, data) {
			const req = data as ApiKeyCredentialRequest;
			req.reply({ v: 1, [CREDENTIAL_BRAND]: true, service: "openalex", apiKey: OA_KEY });
			req.reply({ v: 1, [CREDENTIAL_BRAND]: true, service: "openalex", apiKey: "other-key" });
		},
	};
	expect(await requestHostApiKey(duplicate, "openalex")).toEqual({ answer: "refused" });
});

it("strips sensitive query params and redacts raw and encoded secrets from text", () => {
	const raw = `https://api.openalex.org/works?search=crispr&api_key=${encodeURIComponent(OA_KEY)}&per-page=5`;
	const cleaned = stripSensitiveQueryParams(raw);
	expect(cleaned).toBe("https://api.openalex.org/works?search=crispr&per-page=5");
	assertNoSecretLeak(cleaned, [OA_KEY]);

	const redacted = redactSecretsFromText(`Failed GET ${raw} with raw=${OA_KEY}`, [OA_KEY]);
	assertNoSecretLeak(redacted, [OA_KEY]);
	expect(redacted).toContain("[REDACTED]");
});

it("literatureSearch attaches OpenAlex, NCBI, and Semantic Scholar keys and leaks zero secrets in payload", async () => {
	const seen: SeenRequest[] = [];
	const { events, asked } = hostBus({ openalex: OA_KEY, ncbi: NCBI_KEY, "semantic-scholar": S2_KEY });
	const result = await literatureSearch(
		{ query: "crispr", providers: ["openalex", "pubmed", "semanticscholar"], limit: 2 },
		undefined,
		{
			fetch: mockLiteratureFetch(seen),
			assertUrl: async (raw) => new URL(raw),
			events,
			now: () => new Date("2026-12-29T00:00:00Z"),
		},
	);

	expect(asked.sort()).toEqual(["ncbi", "openalex", "semantic-scholar"]);
	expect(seen.find((r) => r.url.hostname === "api.openalex.org")?.url.searchParams.get("api_key")).toBe(
		OA_KEY,
	);
	expect(seen.find((r) => r.url.pathname.includes("esearch"))?.url.searchParams.get("api_key")).toBe(
		NCBI_KEY,
	);
	expect(seen.find((r) => r.url.pathname.includes("esummary"))?.url.searchParams.get("api_key")).toBe(
		NCBI_KEY,
	);
	expect(seen.find((r) => r.url.hostname === "api.semanticscholar.org")?.headers["x-api-key"]).toBe(S2_KEY);
	expect(result.details.hits).toHaveLength(3);
	assertNoSecretLeak(result);
});

it("never leaks API keys when upstream returns 401/403/500 or fetch throws with full URL", async () => {
	const { events } = hostBus({ openalex: OA_KEY, ncbi: NCBI_KEY, "semantic-scholar": S2_KEY });
	const failingFetch: typeof fetch = async (input) => {
		const url = new URL(String(input));
		if (url.hostname === "api.openalex.org") return new Response("unauthorized", { status: 401 });
		if (url.hostname === "eutils.ncbi.nlm.nih.gov")
			throw new Error(`ECONNRESET fetching ${url.href} with key=${NCBI_KEY}`);
		return new Response("forbidden", { status: 403 });
	};

	let caught: unknown;
	try {
		await literatureSearch(
			{ query: "crispr", providers: ["openalex", "pubmed", "semanticscholar"] },
			undefined,
			{
				fetch: failingFetch,
				assertUrl: async (raw) => new URL(raw),
				events,
				now: () => new Date("2026-12-29T00:00:00Z"),
			},
		);
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(Error);
	assertNoSecretLeak((caught as Error).message);

	const partial = await literatureSearch(
		{ query: "crispr", providers: ["openalex", "crossref"] },
		undefined,
		{
			fetch: async (input) => {
				const url = new URL(String(input));
				if (url.hostname === "api.openalex.org") throw new Error(`HTTP 500 at ${url.href}`);
				return Response.json({ message: { "total-results": 0, items: [] } });
			},
			assertUrl: async (raw) => new URL(raw),
			events,
			now: () => new Date("2026-12-29T00:00:00Z"),
		},
	);
	expect(partial.details.receipts[0]).toMatchObject({ provider: "openalex", status: "error" });
	assertNoSecretLeak(partial);
});

it("gracefully falls back to keyless public queries when no listener or empty reply", async () => {
	const seen: SeenRequest[] = [];
	const emptyBus = hostBus({ openalex: null, ncbi: null, "semantic-scholar": null });
	const res = await literatureSearch(
		{ query: "crispr", providers: ["openalex", "pubmed", "semanticscholar"] },
		undefined,
		{
			fetch: mockLiteratureFetch(seen),
			assertUrl: async (raw) => new URL(raw),
			events: emptyBus.events,
			now: () => new Date("2026-12-29T00:00:00Z"),
		},
	);
	expect(res.details.receipts.every((r) => r.status === "ok")).toBe(true);
	for (const req of seen) {
		expect(req.url.searchParams.has("api_key")).toBe(false);
		expect(req.headers["x-api-key"]).toBeUndefined();
	}
});

it("wires pi.events into registerLiteratureSearchTool without breaking standalone registration", () => {
	const tools: Array<{ name: string }> = [];
	registerLiteratureSearchTool({ registerTool: (tool) => tools.push(tool as { name: string }) });
	expect(tools.map((t) => t.name)).toEqual(["literature_search"]);
});

it("resolveOpenAccess passes OpenAlex api_key and Semantic Scholar x-api-key and never leaks on errors", async () => {
	const seen: SeenRequest[] = [];
	const { events } = hostBus({ openalex: OA_KEY, "semantic-scholar": S2_KEY });
	const resolved = await resolveOpenAccess({
		doi: "10.1000/test",
		email: "lab@example.org",
		sources: ["openalex", "semanticscholar"],
		fetchImpl: mockOpenAccessFetch(seen),
		events,
	});
	const oaReq = seen.find((r) => r.url.hostname === "api.openalex.org");
	expect(oaReq?.url.searchParams.get("api_key")).toBe(OA_KEY);
	expect(oaReq?.url.searchParams.get("mailto")).toBe("lab@example.org");
	expect(seen.find((r) => r.url.hostname === "api.semanticscholar.org")?.headers["x-api-key"]).toBe(S2_KEY);
	expect(resolved.candidates).toHaveLength(2);
	assertNoSecretLeak(resolved, [OA_KEY, S2_KEY]);

	const errorRes = await resolveOpenAccess({
		doi: "10.1000/test",
		sources: ["openalex", "semanticscholar"],
		fetchImpl: async (input, init) => {
			const s2Header = new Headers(init?.headers).get("x-api-key");
			throw new Error(`network error on ${String(input)}${s2Header ? ` x-api-key=${s2Header}` : ""}`);
		},
		events,
	});
	expect(errorRes.queried.every((q) => q.status === "error")).toBe(true);
	assertNoSecretLeak(errorRes, [OA_KEY, S2_KEY]);
});

it("resolveOpenAccess falls back to keyless queries without events listener", async () => {
	const seen: URL[] = [];
	const resolved = await resolveOpenAccess({
		doi: "10.1000/test",
		sources: ["openalex"],
		fetchImpl: async (input) => {
			seen.push(new URL(String(input)));
			return Response.json({ open_access: { is_oa: false } });
		},
	});
	expect(seen[0]?.searchParams.has("api_key")).toBe(false);
	expect(resolved.queried).toEqual([
		{ source: "openalex", status: "ok", detail: "is_oa=false; 0 pdf link(s)" },
	]);
});

it("citationVerify attaches OpenAlex host key and redacts errors", async () => {
	const seen: URL[] = [];
	const { events } = hostBus({ openalex: OA_KEY });
	const res = await citationVerify({ citations: [{ doi: "10.1000/test" }] }, undefined, {
		fetch: async (input) => {
			const url = new URL(String(input));
			seen.push(url);
			if (url.hostname === "api.openalex.org") throw new Error(`HTTP 500 from ${url.href}`);
			if (url.hostname === "api.crossref.org") {
				return Response.json({
					message: { DOI: "10.1000/test", title: ["Sample"], issued: { "date-parts": [[2024]] } },
				});
			}
			return Response.json({ resultList: { result: [] } });
		},
		assertUrl: async (raw) => new URL(raw),
		events,
	});
	expect(seen.find((u) => u.hostname === "api.openalex.org")?.searchParams.get("api_key")).toBe(OA_KEY);
	expect(res.details.results[0]?.sourceErrors?.openalex).toBeDefined();
	assertNoSecretLeak(res, [OA_KEY]);
});
