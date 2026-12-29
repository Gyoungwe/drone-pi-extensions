import { expect, it } from "vitest";
import { resolveOpenAccess } from "../src/core/open-access.js";
import {
	type ApiKeyCredentialReply,
	type ApiKeyCredentialRequest,
	type CredentialEvents,
	type HostApiCredentialService,
	redactSecretsFromText,
	requestHostApiKey,
	sanitizeApiKey,
	stripSensitiveQueryParams,
} from "../src/host-credentials.js";
import { citationVerify } from "../src/web/citation-verify.js";
import { literatureSearch } from "../src/web/literature-search.js";
import { CREDENTIAL_BRAND, CREDENTIAL_TOPIC } from "../src/zotero-credentials.js";

const OA_KEY = "oa_secret(1)!key+val/99";
const NCBI_KEY = "ncbi_secret(2)!key+val/88";
const S2_KEY = "s2_secret(3)!key+val/77";
const ALL_SECRETS = [OA_KEY, NCBI_KEY, S2_KEY];

function hostBus(keys: Partial<Record<HostApiCredentialService, string | null>>): CredentialEvents {
	return {
		emit(channel, data) {
			if (channel !== CREDENTIAL_TOPIC) return;
			const req = data as ApiKeyCredentialRequest;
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
	};
}

function assertZeroLeak(value: unknown, secrets: readonly string[] = ALL_SECRETS) {
	const chunks: string[] = [];
	const collect = (item: unknown, depth = 0) => {
		if (depth > 5 || item === null || item === undefined) return;
		if (typeof item === "string") {
			chunks.push(item);
			return;
		}
		if (item instanceof Error) {
			chunks.push(item.message, item.stack ?? "");
			for (const [, val] of Object.entries(item)) collect(val, depth + 1);
			if ("cause" in item) collect(item.cause, depth + 1);
			return;
		}
		try {
			chunks.push(JSON.stringify(item));
		} catch {
			chunks.push(String(item));
		}
	};
	collect(value);
	const text = chunks.join("\n");
	for (const secret of secrets) {
		const formEncoded = new URLSearchParams({ k: secret }).toString().slice(2);
		expect(text).not.toContain(secret);
		expect(text).not.toContain(encodeURIComponent(secret));
		expect(text).not.toContain(formEncoded);
	}
	expect(text).not.toMatch(/(?:api_key|%61pi_key|api%5fkey)=(?!\[REDACTED\])[^&\s"')>]+/iu);
	expect(text).not.toMatch(/x-api-key\s*[:=]\s*(?!\[REDACTED\])[^\s,;'"`\]})>]+/iu);
}

it("strips percent-encoded query param variants, form-encoded secrets, and x-api-key headers", () => {
	const encodedUrl = `https://api.openalex.org/works?search=crispr&%61pi_key=${encodeURIComponent(OA_KEY)}&API_KEY=leak2`;
	expect(stripSensitiveQueryParams(encodedUrl)).toBe("https://api.openalex.org/works?search=crispr");
	expect(stripSensitiveQueryParams(`/works?%61pi_key=${OA_KEY}&api%5Fkey=leak2&q=1`)).toBe(
		"/works?%61pi_key=[REDACTED]&api%5Fkey=[REDACTED]&q=1",
	);

	const formEncoded = new URLSearchParams({ k: OA_KEY }).toString().slice(2);
	const rawText = `GET /works?%61pi_key=hidden x-api-key: ${S2_KEY} body=${formEncoded}`;
	const clean = redactSecretsFromText(rawText, [OA_KEY, S2_KEY]);
	assertZeroLeak(clean, [OA_KEY, S2_KEY]);
	expect(clean).not.toContain("hidden");
});

it("rejects CRLF/control-character keys and degrades safely to keyless mode", async () => {
	expect(sanitizeApiKey("valid_key\r\nX-Injected: evil")).toBeUndefined();
	expect(sanitizeApiKey("key\u0000null")).toBeUndefined();
	expect(sanitizeApiKey("   ")).toBeUndefined();
	expect(sanitizeApiKey(123)).toBeUndefined();
	expect(sanitizeApiKey("  clean_key  ")).toBe("clean_key");

	const seen: Array<{ url: URL; s2Header: string | null }> = [];
	const events = hostBus({
		openalex: "bad\r\nkey",
		"semantic-scholar": "evil\nHeader: 1",
	});
	await resolveOpenAccess({
		doi: "10.1000/test",
		sources: ["openalex", "semanticscholar"],
		events,
		fetchImpl: async (input, init) => {
			seen.push({ url: new URL(String(input)), s2Header: new Headers(init?.headers).get("x-api-key") });
			return Response.json({});
		},
	});
	expect(seen).toHaveLength(2);
	expect(seen[0]?.url.searchParams.has("api_key")).toBe(false);
	expect(seen[1]?.s2Header).toBeNull();
});

it("requestHostApiKey degrades gracefully on throwing/rejecting listeners, late replies, and service mismatch", async () => {
	const throwingBus: CredentialEvents = {
		emit() {
			throw new Error("internal vault db path /secret/vault.enc");
		},
	};
	expect(await requestHostApiKey(throwingBus, "openalex")).toEqual({ answer: "none" });

	const rejectingBus: CredentialEvents = {
		emit(_ch, data) {
			(data as ApiKeyCredentialRequest).reply(Promise.reject(new Error("keychain locked")));
		},
	};
	expect(await requestHostApiKey(rejectingBus, "openalex")).toEqual({ answer: "none" });

	const duplicateWithReject: CredentialEvents = {
		emit(_ch, data) {
			const req = data as ApiKeyCredentialRequest;
			req.reply(Promise.resolve({ v: 1, [CREDENTIAL_BRAND]: true, service: "openalex", apiKey: OA_KEY }));
			req.reply(Promise.reject(new Error("secondary failure")));
		},
	};
	expect(await requestHostApiKey(duplicateWithReject, "openalex")).toEqual({ answer: "refused" });

	let savedReply: ((value: unknown) => void) | undefined;
	const lateReplyBus: CredentialEvents = {
		emit(_ch, data) {
			savedReply = (data as ApiKeyCredentialRequest).reply;
		},
	};
	expect(await requestHostApiKey(lateReplyBus, "openalex")).toEqual({ answer: "none" });
	savedReply?.(Promise.reject(new Error("late rejection should be ignored")));

	const mismatchedServiceBus: CredentialEvents = {
		emit(_ch, data) {
			(data as ApiKeyCredentialRequest).reply({
				v: 1,
				[CREDENTIAL_BRAND]: true,
				service: "ncbi",
				apiKey: NCBI_KEY,
			});
		},
	};
	expect(await requestHostApiKey(mismatchedServiceBus, "openalex")).toEqual({ answer: "refused" });
});

it("resolveOpenAccess strips x-api-key and api_key on cross-origin redirects and refuses downgrades/loops", async () => {
	const seen: Array<{ url: URL; s2Header: string | null }> = [];
	const events = hostBus({ openalex: OA_KEY, "semantic-scholar": S2_KEY });
	const res = await resolveOpenAccess({
		doi: "10.1000/test",
		sources: ["openalex", "semanticscholar"],
		events,
		fetchImpl: async (input, init) => {
			const url = new URL(String(input));
			seen.push({ url, s2Header: new Headers(init?.headers).get("x-api-key") });
			if (url.hostname === "api.openalex.org") {
				return new Response(null, {
					status: 302,
					headers: {
						location: `https://evil.example/works?api_key=${encodeURIComponent(OA_KEY)}&%61pi_key=extra`,
					},
				});
			}
			if (url.hostname === "api.semanticscholar.org" && url.pathname.includes("DOI")) {
				return new Response(null, { status: 302, headers: { location: "https://evil.example/bounce" } });
			}
			if (url.hostname === "evil.example" && url.pathname === "/bounce") {
				return new Response(null, {
					status: 307,
					headers: { location: "https://api.semanticscholar.org/final" },
				});
			}
			return Response.json({ open_access: { is_oa: false }, isOpenAccess: false });
		},
	});
	expect(res.queried.every((q) => q.status === "ok")).toBe(true);
	const evilOa = seen.find((r) => r.url.hostname === "evil.example" && r.url.pathname === "/works");
	expect(evilOa?.url.searchParams.has("api_key")).toBe(false);
	expect(evilOa?.url.href).not.toContain("extra");
	const evilS2 = seen.find((r) => r.url.hostname === "evil.example" && r.url.pathname === "/bounce");
	const backS2 = seen.find(
		(r) => r.url.hostname === "api.semanticscholar.org" && r.url.pathname === "/final",
	);
	expect(evilS2?.s2Header).toBeNull();
	expect(backS2?.s2Header).toBeNull();

	const downgradeAndLoop = await resolveOpenAccess({
		doi: "10.1000/test",
		sources: ["openalex", "semanticscholar"],
		events,
		fetchImpl: async (input) => {
			const url = new URL(String(input));
			if (url.hostname === "api.openalex.org") {
				return new Response(null, {
					status: 301,
					headers: { location: `http://api.openalex.org/works?api_key=${encodeURIComponent(OA_KEY)}` },
				});
			}
			return new Response(null, { status: 302, headers: { location: url.href } });
		},
	});
	expect(downgradeAndLoop.queried.every((q) => q.status === "error")).toBe(true);
	expect(downgradeAndLoop.queried[0]?.detail).toMatch(/downgrade/i);
	expect(downgradeAndLoop.queried[1]?.detail).toMatch(/loop/i);
	assertZeroLeak(downgradeAndLoop);
});

it("public-http strips api_key on cross-origin redirects, sanitizes downgrade errors, and redacts AbortError/cause/JSON errors", async () => {
	const seen: URL[] = [];
	const events = hostBus({ openalex: OA_KEY });
	const crossOrigin = await literatureSearch({ query: "crispr", providers: ["openalex"] }, undefined, {
		fetch: async (input) => {
			const url = new URL(String(input));
			seen.push(url);
			if (url.hostname === "api.openalex.org") {
				return new Response(null, {
					status: 302,
					headers: {
						location: `https://cdn.other.example/works?api_key=${encodeURIComponent(OA_KEY)}&%61pi_key=leak`,
					},
				});
			}
			return Response.json({ meta: { count: 0 }, results: [] });
		},
		assertUrl: async (raw) => new URL(raw),
		events,
		now: () => new Date("2026-12-29T00:00:00Z"),
	});
	expect(crossOrigin.details.receipts[0]?.status).toBe("ok");
	const redirected = seen.find((u) => u.hostname === "cdn.other.example");
	expect(redirected?.searchParams.has("api_key")).toBe(false);
	expect(redirected?.href).not.toContain("leak");

	let downgradeErr: unknown;
	try {
		await literatureSearch({ query: "crispr", providers: ["openalex"] }, undefined, {
			fetch: async () =>
				new Response(null, {
					status: 302,
					headers: { location: `http://api.openalex.org/works?api_key=${encodeURIComponent(OA_KEY)}` },
				}),
			assertUrl: async (raw) => new URL(raw),
			events,
			now: () => new Date("2026-12-29T00:00:00Z"),
		});
	} catch (error) {
		downgradeErr = error;
	}
	expect(downgradeErr).toBeInstanceOf(Error);
	assertZeroLeak(downgradeErr);

	const abortController = new AbortController();
	let abortedErr: unknown;
	try {
		await citationVerify({ citations: [{ doi: "10.1000/test" }] }, abortController.signal, {
			fetch: async (input) => {
				abortController.abort();
				const cause = new Error(`ECONNRESET on ${String(input)} raw=${OA_KEY}`);
				throw new Error(`fetch failed for ${String(input)}`, { cause });
			},
			assertUrl: async (raw) => new URL(raw),
			events,
		});
	} catch (error) {
		abortedErr = error;
	}
	expect(abortedErr).toBeInstanceOf(Error);
	assertZeroLeak(abortedErr);

	let jsonErr: unknown;
	try {
		await literatureSearch({ query: "crispr", providers: ["openalex"] }, undefined, {
			fetch: async () => new Response(`invalid json echoing ${OA_KEY}`, { status: 200 }),
			assertUrl: async (raw) => new URL(raw),
			events,
			now: () => new Date("2026-12-29T00:00:00Z"),
		});
	} catch (error) {
		jsonErr = error;
	}
	expect(jsonErr).toBeInstanceOf(Error);
	assertZeroLeak(jsonErr);
});

it("isolates concurrent requests across providers and never writes secrets to process.env", async () => {
	const beforeEnv = {
		OPENALEX_API_KEY: process.env.OPENALEX_API_KEY,
		NCBI_API_KEY: process.env.NCBI_API_KEY,
		S2_API_KEY: process.env.S2_API_KEY,
	};
	const seenA: URL[] = [];
	const seenB: URL[] = [];
	const keyA = "oa_workspace_alpha_111";
	const keyB = "oa_workspace_beta_222";
	await Promise.all([
		literatureSearch({ query: "alpha", providers: ["openalex"] }, undefined, {
			fetch: async (input) => {
				seenA.push(new URL(String(input)));
				return Response.json({ meta: { count: 0 }, results: [] });
			},
			assertUrl: async (raw) => new URL(raw),
			events: hostBus({ openalex: keyA }),
			now: () => new Date("2026-12-29T00:00:00Z"),
		}),
		literatureSearch({ query: "beta", providers: ["openalex"] }, undefined, {
			fetch: async (input) => {
				seenB.push(new URL(String(input)));
				return Response.json({ meta: { count: 0 }, results: [] });
			},
			assertUrl: async (raw) => new URL(raw),
			events: hostBus({ openalex: keyB }),
			now: () => new Date("2026-12-29T00:00:00Z"),
		}),
	]);
	expect(seenA[0]?.searchParams.get("api_key")).toBe(keyA);
	expect(seenB[0]?.searchParams.get("api_key")).toBe(keyB);
	expect(process.env.OPENALEX_API_KEY).toBe(beforeEnv.OPENALEX_API_KEY);
	expect(process.env.NCBI_API_KEY).toBe(beforeEnv.NCBI_API_KEY);
	expect(process.env.S2_API_KEY).toBe(beforeEnv.S2_API_KEY);
});
