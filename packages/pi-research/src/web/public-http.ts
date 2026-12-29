import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { readLimitedText } from "@gyoungwe/node-runtime/response-text";
import {
	assertPublicUrl,
	buildPinnedLookup,
	FAKE_IP_CIDR,
	followRedirects,
	normalizeHostname,
	type PinnedAddress,
	REDIRECT_STATUSES,
	requestPinnedHttpsStream,
	resolvePinnedAddress,
} from "@gyoungwe/node-runtime/url-guard";
import {
	assertSafeCrossOriginUrl,
	extractRequestSecrets,
	redactSecretsFromText,
	safeCancelBody,
	sanitizeError,
	stripSensitiveQueryParams,
} from "../host-credentials.js";

/**
 * Shared SSRF-guarded HTTP helpers and identifier normalizers for `literature_search`,
 * `literature_fulltext` and `citation_verify`.
 */

export const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_REDIRECTS = 5;

export type AssertUrl = (rawUrl: string) => Promise<URL>;

export interface PublicHttpPorts {
	fetch: typeof fetch;
	assertUrl?: AssertUrl;
	now?: () => Date;
	timeoutMs?: number;
	maxBytes?: number;
}

export interface HttpResponseError extends Error {
	status: number;
	url: string;
}

export interface PublicHttpClient {
	getJson(url: URL, headers?: Record<string, string>): Promise<unknown>;
	getText(
		url: URL,
		headers?: Record<string, string>,
	): Promise<{ text: string; status: number; contentType: string }>;
	getJsonOrNull(url: URL, headers?: Record<string, string>): Promise<{ status: number; data: unknown }>;
}

export function defaultAssertPublicUrl(rawUrl: string): Promise<URL> {
	return assertPublicUrl(rawUrl, [FAKE_IP_CIDR]);
}

function makeHttpError(status: number, url: URL): HttpResponseError {
	const error = new Error(`HTTP ${status} from ${url.host}`) as HttpResponseError;
	error.status = status;
	error.url = stripSensitiveQueryParams(url);
	return error;
}

function requestPinnedHttpStream(
	url: URL,
	pinned: PinnedAddress,
	headers: Record<string, string>,
	signal: AbortSignal | undefined,
): Promise<Response> {
	return new Promise((resolveResponse, rejectResponse) => {
		const host = normalizeHostname(url.hostname);
		let settled = false;
		let activeRes: { destroy(err?: Error): void; once(ev: string, fn: () => void): void } | undefined;
		const detachAbort = () => signal?.removeEventListener("abort", onAbort);
		const done = (res?: Response, err?: Error, keepAbort = false) => {
			if (settled) return;
			settled = true;
			if (!keepAbort) detachAbort();
			if (err) rejectResponse(err);
			else if (res) resolveResponse(res);
		};
		const req = httpRequest(
			{
				hostname: host,
				port: url.port ? Number(url.port) : 80,
				path: `${url.pathname}${url.search}`,
				method: "GET",
				agent: false,
				headers: { ...headers, host: url.host },
				lookup: buildPinnedLookup(pinned),
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const webHeaders = new Headers();
				for (const [k, v] of Object.entries(res.headers)) {
					if (v === undefined) continue;
					for (const item of Array.isArray(v) ? v : [v]) webHeaders.append(k, item);
				}
				try {
					if (REDIRECT_STATUSES.has(status) || status === 204 || status === 205 || status === 304) {
						res.resume();
						done(new Response(null, { status, headers: webHeaders }));
						return;
					}
					activeRes = res;
					res.once("close", detachAbort);
					done(
						new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers: webHeaders }),
						undefined,
						true,
					);
				} catch (err) {
					res.resume();
					done(undefined, err instanceof Error ? err : new Error(String(err)));
				}
			},
		);
		const onAbort = () => {
			const err = signal?.reason instanceof Error ? signal.reason : new Error("HTTP request aborted");
			req.destroy(err);
			activeRes?.destroy(err);
			done(undefined, err);
		};
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		req.on("error", (err) => done(undefined, err instanceof Error ? err : new Error(String(err))));
		req.end();
	});
}

async function fetchPinned(
	href: string,
	init: { signal?: AbortSignal; headers: Record<string, string> },
): Promise<Response> {
	const target = new URL(href);
	if (target.protocol !== "http:" && target.protocol !== "https:") {
		throw new Error(`Unsupported protocol: ${target.protocol}`);
	}
	if (target.username || target.password) throw new Error("URL must not contain credentials");
	const pinned = await resolvePinnedAddress(target.hostname, undefined, [FAKE_IP_CIDR]);
	if (target.protocol === "https:") {
		const outcome = await requestPinnedHttpsStream(target, pinned, {
			headers: init.headers,
			signal: init.signal,
		});
		if (outcome.kind === "redirect") {
			const headers = new Headers();
			if (outcome.location) headers.set("location", outcome.location);
			return new Response(null, { status: outcome.status, headers });
		}
		return outcome.response;
	}
	return requestPinnedHttpStream(target, pinned, init.headers, init.signal);
}

async function fetchGuarded(
	ports: PublicHttpPorts,
	url: URL,
	headers: Record<string, string>,
	signal: AbortSignal | undefined,
): Promise<Response> {
	const secrets = extractRequestSecrets(url, headers);
	const usePinned = ports.fetch === globalThis.fetch && !ports.assertUrl;
	const check = ports.assertUrl ?? defaultAssertPublicUrl;
	const timeout = AbortSignal.timeout(ports.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	try {
		const start = usePinned ? new URL(url.href) : await check(url.href);
		const visited = new Set<string>([start.href]);
		let crossedOrigin = false;
		const { response } = await followRedirects(start, {
			fetcher: usePinned
				? (href, init) => fetchPinned(href, init)
				: (href, init) => ports.fetch(new URL(href), init),
			headers,
			signal: combined,
			maxRedirects: MAX_REDIRECTS,
			validateRedirect: async (location, current) => {
				let candidate = new URL(location, current);
				if (candidate.origin !== start.origin || candidate.origin !== current.origin || crossedOrigin) {
					crossedOrigin = true;
					candidate = assertSafeCrossOriginUrl(candidate, secrets);
				}
				const next = usePinned ? candidate : await check(candidate.href);
				if (current.protocol === "https:" && next.protocol === "http:") {
					throw new Error(
						`Refused HTTPS to HTTP redirect downgrade from ${stripSensitiveQueryParams(current, secrets)}`,
					);
				}
				if (visited.has(next.href)) {
					throw new Error(`Redirect loop detected from ${stripSensitiveQueryParams(start, secrets)}`);
				}
				visited.add(next.href);
				return next;
			},
			missingLocationError: (current, status) =>
				new Error(
					`Redirect without Location from ${stripSensitiveQueryParams(current, secrets)} (HTTP ${status})`,
				),
			tooManyRedirectsError: (startUrl, max) =>
				new Error(`Too many redirects (max ${max}) from ${stripSensitiveQueryParams(startUrl, secrets)}`),
		});
		return response as Response;
	} catch (error) {
		throw sanitizeError(error, secrets);
	}
}

function readBoundedText(response: Response, maxBytes: number, url: URL) {
	return readLimitedText(response, maxBytes, `Response from ${url.host} exceeded ${maxBytes} bytes limit`);
}

function parseJsonSafely(rawBody: string, secrets: readonly string[]): unknown {
	try {
		return JSON.parse(rawBody);
	} catch {
		const safeBody = redactSecretsFromText(rawBody, secrets);
		try {
			return JSON.parse(safeBody);
		} catch (redactedErr) {
			throw sanitizeError(redactedErr, secrets);
		}
	}
}

export function createPublicHttpClient(
	ports: PublicHttpPorts,
	signal: AbortSignal | undefined,
	defaultUserAgent: string,
): PublicHttpClient {
	const maxBytes = ports.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
	const baseHeaders = (accept: string, extra?: Record<string, string>) => ({
		accept,
		"user-agent": defaultUserAgent,
		...extra,
	});
	return {
		async getJson(url, headers) {
			const reqHeaders = baseHeaders("application/json", headers);
			const response = await fetchGuarded(ports, url, reqHeaders, signal);
			if (!response.ok) {
				await safeCancelBody(response);
				throw makeHttpError(response.status, url);
			}
			const secrets = extractRequestSecrets(url, reqHeaders);
			try {
				return parseJsonSafely(await readBoundedText(response, maxBytes, url), secrets);
			} catch (error) {
				throw sanitizeError(error, secrets);
			}
		},
		async getJsonOrNull(url, headers) {
			const reqHeaders = baseHeaders("application/json", headers);
			const response = await fetchGuarded(ports, url, reqHeaders, signal);
			if (response.status === 404) {
				await safeCancelBody(response);
				return { status: 404, data: null };
			}
			if (!response.ok) {
				await safeCancelBody(response);
				throw makeHttpError(response.status, url);
			}
			const secrets = extractRequestSecrets(url, reqHeaders);
			try {
				return {
					status: response.status,
					data: parseJsonSafely(await readBoundedText(response, maxBytes, url), secrets),
				};
			} catch (error) {
				throw sanitizeError(error, secrets);
			}
		},
		async getText(url, headers) {
			const reqHeaders = baseHeaders("application/xml, text/xml, text/plain;q=0.8, */*;q=0.5", headers);
			const response = await fetchGuarded(ports, url, reqHeaders, signal);
			if (!response.ok) {
				await safeCancelBody(response);
				throw makeHttpError(response.status, url);
			}
			try {
				return {
					text: await readBoundedText(response, maxBytes, url),
					status: response.status,
					contentType: response.headers.get("content-type") ?? "",
				};
			} catch (error) {
				throw sanitizeError(error, extractRequestSecrets(url, reqHeaders));
			}
		},
	};
}

export type JsonRecord = Record<string, unknown>;

export const asRecord = (value: unknown): JsonRecord =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};

export const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const cleanText = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.replaceAll(/\s+/gu, " ").trim() : undefined;

export const parseYear = (value: unknown): number | undefined => {
	const found = /\b(\d{4})\b/u.exec(String(value ?? ""));
	return found ? Number(found[1]) : undefined;
};

export function normalizeBareDoi(value: unknown): string | undefined {
	const raw = cleanText(value);
	if (!raw) return undefined;
	const stripped = raw.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/iu, "").trim();
	return /^10\.\d{4,9}\/\S+$/u.test(stripped) ? stripped : undefined;
}

export function normalizeNumericPmid(value: unknown): string | undefined {
	const raw = cleanText(value);
	if (!raw) return undefined;
	const stripped = raw.replace(/^pmid:\s*/iu, "").trim();
	return /^\d{1,10}$/u.test(stripped) ? stripped : undefined;
}

export function normalizePmcId(value: unknown): string | undefined {
	const raw = cleanText(value);
	if (!raw) return undefined;
	const match = /^(?:pmc)?(\d{1,10})$/iu.exec(raw.replace(/^pmcid:\s*/iu, "").trim());
	return match ? `PMC${match[1]}` : undefined;
}

const XML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
});

function safeCodePoint(code: number, fallback: string): string {
	if (!Number.isInteger(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
		return fallback;
	}
	return String.fromCodePoint(code);
}

export function decodeXmlEntities(text: string): string {
	return text.replaceAll(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/gu, (full, hex, dec, named) => {
		if (hex) return safeCodePoint(Number.parseInt(hex, 16), full);
		if (dec) return safeCodePoint(Number.parseInt(dec, 10), full);
		return XML_ENTITIES[named] ?? full;
	});
}
