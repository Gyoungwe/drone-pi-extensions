import { assertPublicUrl, FAKE_IP_CIDR } from "./ip-guard.js";

/**
 * Shared SSRF-guarded HTTP helpers and identifier normalizers for `literature_search`,
 * `literature_fulltext` and `citation_verify`.
 */

export const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIP_HEADERS = new Set(["x-api-key", "authorization", "proxy-authorization", "cookie"]);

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
	error.url = url.href;
	return error;
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
	const cleaned: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (!CROSS_ORIGIN_STRIP_HEADERS.has(key.toLowerCase())) cleaned[key] = value;
	}
	return cleaned;
}

async function fetchGuarded(
	ports: PublicHttpPorts,
	url: URL,
	headers: Record<string, string>,
	signal: AbortSignal | undefined,
): Promise<Response> {
	const check = ports.assertUrl ?? defaultAssertPublicUrl;
	const timeout = AbortSignal.timeout(ports.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let current = await check(url.href);
	let currentHeaders = { ...headers };
	for (let hop = 0; ; hop++) {
		const response = await ports.fetch(current, {
			headers: currentHeaders,
			redirect: "manual",
			signal: combined,
		});
		if (!REDIRECT_STATUSES.has(response.status)) return response;
		const location = response.headers.get("location");
		await response.body?.cancel();
		if (!location)
			throw new Error(`Redirect without Location from ${current.href} (HTTP ${response.status})`);
		if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects (max ${MAX_REDIRECTS}) from ${url.href}`);
		const next = await check(new URL(location, current).href);
		if (next.origin !== current.origin) currentHeaders = stripSensitiveHeaders(currentHeaders);
		current = next;
	}
}

async function readBoundedText(response: Response, maxBytes: number, url: URL): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new Error(`Response from ${url.host} exceeded ${maxBytes} bytes limit`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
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
			const response = await fetchGuarded(ports, url, baseHeaders("application/json", headers), signal);
			if (!response.ok) {
				await response.body?.cancel();
				throw makeHttpError(response.status, url);
			}
			return JSON.parse(await readBoundedText(response, maxBytes, url));
		},
		async getJsonOrNull(url, headers) {
			const response = await fetchGuarded(ports, url, baseHeaders("application/json", headers), signal);
			if (response.status === 404) {
				await response.body?.cancel();
				return { status: 404, data: null };
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw makeHttpError(response.status, url);
			}
			return { status: response.status, data: JSON.parse(await readBoundedText(response, maxBytes, url)) };
		},
		async getText(url, headers) {
			const response = await fetchGuarded(
				ports,
				url,
				baseHeaders("application/xml, text/xml, text/plain;q=0.8, */*;q=0.5", headers),
				signal,
			);
			if (!response.ok) {
				await response.body?.cancel();
				throw makeHttpError(response.status, url);
			}
			return {
				text: await readBoundedText(response, maxBytes, url),
				status: response.status,
				contentType: response.headers.get("content-type") ?? "",
			};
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
