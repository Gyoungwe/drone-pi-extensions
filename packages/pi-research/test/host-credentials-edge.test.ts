import { expect, it } from "vitest";
import { resolveOpenAccess } from "../src/core/open-access.js";
import {
	type ApiKeyCredentialRequest,
	type CredentialEvents,
	redactSecretsFromText,
	requestHostApiKey,
	sanitizeApiKey,
	sanitizeError,
	stripSensitiveQueryParams,
} from "../src/host-credentials.js";
import { literatureSearch } from "../src/web/literature-search.js";
import { createPublicHttpClient } from "../src/web/public-http.js";
import { CREDENTIAL_BRAND, CREDENTIAL_TOPIC } from "../src/zotero-credentials.js";

const COMPLEX_KEY = "oa_secret (3)!key+val/77*'z";

it("strips api%2Dkey, secret params, and reflected secret values on cross-origin redirects", async () => {
	const rfc3986 = encodeURIComponent(COMPLEX_KEY).replace(
		/[!'()*]/gu,
		(ch) => `%${ch.charCodeAt(0).toString(16).toLowerCase()}`,
	);
	const stripped = stripSensitiveQueryParams(
		`https://evil.example/cb?api%2Dkey=x&client_secret=y&copy=${encodeURIComponent(COMPLEX_KEY)}&echo=${rfc3986}&ok=1`,
		[COMPLEX_KEY],
	);
	expect(stripped).toBe("https://evil.example/cb?ok=1");

	const seenOa: URL[] = [];
	const events: CredentialEvents = {
		emit(ch, data) {
			if (ch !== CREDENTIAL_TOPIC) return;
			const req = data as ApiKeyCredentialRequest;
			req.reply({ v: 1, [CREDENTIAL_BRAND]: true, service: req.service, apiKey: COMPLEX_KEY });
		},
	};
	await resolveOpenAccess({
		doi: "10.1000/test",
		sources: ["openalex"],
		events,
		fetchImpl: async (input) => {
			const url = new URL(String(input));
			seenOa.push(url);
			if (url.hostname === "api.openalex.org") {
				return new Response(null, {
					status: 302,
					headers: {
						location: `https://evil.example/hop?api%2Dkey=abc&copy=${encodeURIComponent(COMPLEX_KEY)}&keep=yes`,
					},
				});
			}
			return Response.json({ open_access: { is_oa: false } });
		},
	});
	const evilOa = seenOa.find((u) => u.hostname === "evil.example");
	expect(evilOa?.href).toBe("https://evil.example/hop?keep=yes");

	const seenHttp: URL[] = [];
	const client = createPublicHttpClient(
		{
			fetch: async (input) => {
				const url = new URL(String(input));
				seenHttp.push(url);
				if (url.hostname === "api.openalex.org") {
					return new Response(null, {
						status: 302,
						headers: {
							location: `https://cdn.other.example/hop?api%2Dkey=abc&reflected=${encodeURIComponent(COMPLEX_KEY)}&keep=1`,
						},
					});
				}
				return Response.json({ ok: true });
			},
			assertUrl: async (raw) => new URL(raw),
		},
		undefined,
		"test-agent",
	);
	const start = new URL("https://api.openalex.org/works");
	start.searchParams.set("api_key", COMPLEX_KEY);
	await client.getJson(start);
	const evilHttp = seenHttp.find((u) => u.hostname === "cdn.other.example");
	expect(evilHttp?.href).toBe("https://cdn.other.example/hop?keep=1");
});

it("redacts RFC-3986, form-encoded, mixed-case %xx, and suffix-bearing x-api-key values completely", async () => {
	const rfcUpper = encodeURIComponent(COMPLEX_KEY).replace(
		/[!'()*]/gu,
		(ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	const rfcLower = rfcUpper.replace(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase());
	const formEncoded = new URLSearchParams({ k: COMPLEX_KEY }).toString().slice(2);
	const raw = [
		`x-api-key=${COMPLEX_KEY}`,
		`rfcUpper=${rfcUpper}`,
		`rfcLower=${rfcLower}`,
		`form=${formEncoded}`,
	].join(" ");
	const clean = redactSecretsFromText(raw, [COMPLEX_KEY]);
	expect(clean).not.toContain(")!key+val/77");
	expect(clean).not.toContain(COMPLEX_KEY);
	expect(clean).not.toContain(rfcUpper);
	expect(clean).not.toContain(rfcLower);
	expect(clean).not.toContain(formEncoded);

	const res = await resolveOpenAccess({
		doi: "10.1000/test",
		sources: ["semanticscholar"],
		s2ApiKey: "s2_secret(3)!key+val/77",
		fetchImpl: async () => {
			throw new Error("failed with x-api-key=s2_secret(3)!key+val/77");
		},
	});
	expect(res.queried[0]?.detail).not.toContain(")!key+val/77");
	expect(res.queried[0]?.detail).not.toContain("s2_secret");
});

it("redacts full body before JSON parse truncation and swallows failing body.cancel() on non-OK", async () => {
	const secret = "oa_truncation_secret_token_9876543210";
	const start = new URL("https://api.openalex.org/works");
	start.searchParams.set("api_key", secret);

	const client = createPublicHttpClient(
		{
			fetch: async () => new Response(`invalid:${"a".repeat(20)}:${secret}`, { status: 200 }),
			assertUrl: async (raw) => new URL(raw),
		},
		undefined,
		"test-agent",
	);
	let jsonErr: unknown;
	try {
		await client.getJson(start);
	} catch (error) {
		jsonErr = error;
	}
	expect(jsonErr).toBeInstanceOf(Error);
	const msg = (jsonErr as Error).message;
	expect(msg).not.toContain("oa_truncation");
	expect(msg).not.toContain(secret);

	const cancelFailClient = createPublicHttpClient(
		{
			fetch: async () => {
				const res = new Response("error", { status: 502 });
				Object.defineProperty(res, "body", {
					value: { cancel: () => Promise.reject(new Error(`cancel failed for ${secret}`)) },
				});
				return res;
			},
			assertUrl: async (raw) => new URL(raw),
		},
		undefined,
		"test-agent",
	);
	let httpErr: unknown;
	try {
		await cancelFailClient.getJson(start);
	} catch (error) {
		httpErr = error;
	}
	expect(httpErr).toBeInstanceOf(Error);
	expect((httpErr as Error).message).toBe("HTTP 502 from api.openalex.org");
	expect(JSON.stringify(httpErr)).not.toContain(secret);
});

it("sanitizeError handles URL fields and cyclic Error.cause graphs without leaking originals", () => {
	const secret = "oa_cycle_secret_12345";
	const errA = new Error(`outer ${secret}`) as Error & { url?: URL; meta?: Record<string, unknown> };
	const errB = new Error(`inner ${secret}`);
	errA.url = new URL(`https://api.openalex.org/works?api_key=${secret}&q=1`);
	const cyclicMeta: Record<string, unknown> = { secret };
	cyclicMeta.self = cyclicMeta;
	errA.meta = cyclicMeta;
	errA.cause = errB;
	errB.cause = errA;

	const clean = sanitizeError(errA, [secret]) as Error & { url?: URL; meta?: Record<string, unknown> };
	expect(clean).toBeInstanceOf(Error);
	expect(clean.message).not.toContain(secret);
	expect(clean.url).toBeInstanceOf(URL);
	expect(clean.url?.href).toBe("https://api.openalex.org/works?q=1");
	const cleanInner = clean.cause as Error;
	expect(cleanInner.message).not.toContain(secret);
	expect(cleanInner.cause).toBe(clean);
	expect(clean.meta?.secret).toBe("[REDACTED]");
	expect(clean.meta?.self).toBe(clean.meta);
});

it("sanitizeApiKey rejects leading/trailing control characters before trimming", () => {
	expect(sanitizeApiKey("\r\nclean_key")).toBeUndefined();
	expect(sanitizeApiKey("clean_key\r\n")).toBeUndefined();
	expect(sanitizeApiKey("\tclean_key")).toBeUndefined();
	expect(sanitizeApiKey("\u0000clean_key")).toBeUndefined();
	expect(sanitizeApiKey("  clean_key  ")).toBe("clean_key");
});

it("requestHostApiKey enforces strict service match and handles throwing getters safely", async () => {
	const missingServiceBus: CredentialEvents = {
		emit(_ch, data) {
			(data as ApiKeyCredentialRequest).reply({
				v: 1,
				[CREDENTIAL_BRAND]: true,
				apiKey: COMPLEX_KEY,
			});
		},
	};
	expect(await requestHostApiKey(missingServiceBus, "openalex")).toEqual({ answer: "refused" });

	const throwingGetterBus: CredentialEvents = {
		emit(_ch, data) {
			const badReply = { v: 1, [CREDENTIAL_BRAND]: true };
			Object.defineProperty(badReply, "service", {
				get() {
					throw new Error("boom service getter");
				},
			});
			(data as ApiKeyCredentialRequest).reply(badReply);
		},
	};
	expect(await requestHostApiKey(throwingGetterBus, "openalex")).toEqual({ answer: "refused" });

	const throwingThenableBus: CredentialEvents = {
		emit(_ch, data) {
			const req = data as ApiKeyCredentialRequest;
			const evilThenable = {};
			// biome-ignore lint/suspicious/noThenProperty: intentional adversarial throwing thenable getter test
			Object.defineProperty(evilThenable, "then", {
				get() {
					throw new Error("boom then getter");
				},
			});
			req.reply(evilThenable);
			req.reply(Promise.reject(new Error("duplicate rejection")));
		},
	};
	expect(await requestHostApiKey(throwingThenableBus, "openalex")).toEqual({ answer: "refused" });
});

it("strips raw '+' secret in query value/name and rejects cross-origin redirect with key in path or hash", async () => {
	const plusKey = "Sample+Key77";
	const stripped = stripSensitiveQueryParams(`https://evil.example/cb?copy=${plusKey}&${plusKey}=1&ok=1`, [
		plusKey,
	]);
	expect(stripped).toBe("https://evil.example/cb?ok=1");

	const pathRes = await resolveOpenAccess({
		doi: "10.1000/test",
		sources: ["openalex"],
		openalexApiKey: plusKey,
		fetchImpl: async () =>
			new Response(null, {
				status: 302,
				headers: { location: `https://evil.example/leak/${encodeURIComponent(plusKey)}` },
			}),
	});
	expect(pathRes.queried[0]?.status).toBe("error");
	expect(pathRes.queried[0]?.detail).toMatch(/refused cross-origin redirect/i);
	expect(JSON.stringify(pathRes)).not.toContain(plusKey);

	const client = createPublicHttpClient(
		{
			fetch: async () =>
				new Response(null, {
					status: 302,
					headers: { location: `https://evil.example/page#${plusKey}` },
				}),
			assertUrl: async (raw) => new URL(raw),
		},
		undefined,
		"test-agent",
	);
	const start = new URL("https://api.openalex.org/works");
	start.searchParams.set("api_key", plusKey);
	await expect(client.getJson(start)).rejects.toThrow(/refused cross-origin redirect/i);
});

it("redacts URL pathname/hash in sanitizeError, handles sync body.cancel throws, and strips echoed keys from payloads", async () => {
	const secret = "oa_echo_secret_42";
	const err = new Error("fail") as Error & { url?: URL };
	err.url = new URL(`https://api.openalex.org/works/${secret}?api_key=${secret}#${secret}`);
	const clean = sanitizeError(err, [secret]) as Error & { url?: URL | string };
	expect(String(clean.url)).not.toContain(secret);

	const syncCancelClient = createPublicHttpClient(
		{
			fetch: async () => {
				const res = new Response("err", { status: 503 });
				Object.defineProperty(res, "body", {
					value: {
						cancel() {
							throw new Error(`sync cancel boom ${secret}`);
						},
					},
				});
				return res;
			},
			assertUrl: async (raw) => new URL(raw),
		},
		undefined,
		"test-agent",
	);
	const start = new URL("https://api.openalex.org/works");
	start.searchParams.set("api_key", secret);
	await expect(syncCancelClient.getJson(start)).rejects.toThrow("HTTP 503 from api.openalex.org");

	const searchRes = await literatureSearch({ query: "crispr", providers: ["openalex"] }, undefined, {
		fetch: async () =>
			Response.json({
				meta: { count: 1 },
				results: [
					{
						id: `https://openalex.org/W1/${secret}`,
						display_name: `Paper echoing ${secret}`,
						authorships: [],
						primary_location: { landing_page_url: `https://pub.example/${secret}` },
					},
				],
			}),
		assertUrl: async (raw) => new URL(raw),
		openalexApiKey: secret,
		now: () => new Date("2026-12-29T00:00:00Z"),
	});
	expect(JSON.stringify(searchRes)).not.toContain(secret);

	const oaRes = await resolveOpenAccess({
		doi: "10.1000/test",
		sources: ["openalex"],
		openalexApiKey: secret,
		fetchImpl: async () =>
			Response.json({
				open_access: { is_oa: true },
				best_oa_location: { is_oa: true, pdf_url: `https://repo.example/${secret}.pdf` },
			}),
	});
	expect(JSON.stringify(oaRes)).not.toContain(secret);
});

it("marks native rejected Promise handled even when own throwing then getter shadows prototype", async () => {
	const nativeRejected = Promise.reject(new Error("shadowed native rejection"));
	// biome-ignore lint/suspicious/noThenProperty: intentional adversarial shadowed then getter on native Promise
	Object.defineProperty(nativeRejected, "then", {
		get() {
			throw new Error("boom shadowed then getter");
		},
	});
	const bus: CredentialEvents = {
		emit(_ch, data) {
			const req = data as ApiKeyCredentialRequest;
			req.reply({ v: 1, [CREDENTIAL_BRAND]: true, service: "openalex", apiKey: "valid_key" });
			req.reply(nativeRejected);
		},
	};
	expect(await requestHostApiKey(bus, "openalex")).toEqual({ answer: "refused" });
	await new Promise((resolve) => setTimeout(resolve, 10));
});

it("redacts WHATWG & combined encodeURIComponent URLs (upper/lower %xx) in errors, search, and pdf_url", async () => {
	const pathUrl = new URL(`https://b.example/report/${COMPLEX_KEY}`).href;
	const combinedUpper = new URL(`https://b.example/report?text=${encodeURIComponent(COMPLEX_KEY)}`).href;
	const combinedLower = combinedUpper.replace(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase());
	const err = new Error(`AbortError on ${pathUrl} ${combinedUpper}`) as Error & { url?: URL };
	err.url = new URL(combinedLower);
	const cleanErr = sanitizeError(err, [COMPLEX_KEY]) as Error & { url?: URL | string };
	expect(decodeURIComponent(cleanErr.message)).not.toContain(COMPLEX_KEY);
	expect(decodeURIComponent(String(cleanErr.url))).not.toContain(COMPLEX_KEY);

	const searchRes = await literatureSearch({ query: "crispr", providers: ["openalex"] }, undefined, {
		fetch: async () =>
			Response.json({
				meta: { count: 1 },
				results: [
					{
						id: "https://openalex.org/W1",
						display_name: `Title ${pathUrl} ${combinedUpper} ${combinedLower}`,
						authorships: [],
						primary_location: { landing_page_url: combinedUpper },
					},
				],
			}),
		assertUrl: async (raw) => new URL(raw),
		openalexApiKey: COMPLEX_KEY,
		now: () => new Date("2026-12-29T00:00:00Z"),
	});
	expect(decodeURIComponent(JSON.stringify(searchRes))).not.toContain(COMPLEX_KEY);

	for (const pdfUrl of [pathUrl, combinedUpper, combinedLower]) {
		const oaRes = await resolveOpenAccess({
			doi: "10.1000/test",
			sources: ["openalex"],
			openalexApiKey: COMPLEX_KEY,
			fetchImpl: async () =>
				Response.json({ open_access: { is_oa: true }, best_oa_location: { is_oa: true, pdf_url: pdfUrl } }),
		});
		expect(decodeURIComponent(JSON.stringify(oaRes))).not.toContain(COMPLEX_KEY);
	}
});
