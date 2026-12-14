import dns from "node:dns";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
	type DnsLookupFn,
	REDIRECT_STATUSES,
	requestPinnedHttps,
	resolvePinnedAddress,
} from "./url-guard.js";
import { type Cidr, isAllowedIp, isPrivateOrReservedIp, normalizeHostname } from "./url-guard-ip.js";

export type BoundedResponse = Pick<Response, "ok"> &
	Partial<Pick<Response, "status" | "headers" | "body" | "text" | "arrayBuffer">>;

export type HttpsDownloadFetcher = (
	url: string,
	init: { signal?: AbortSignal; headers: Record<string, string>; redirect: "manual"; method?: string },
) => Promise<BoundedResponse>;

export interface FollowRedirectsOptions {
	readonly fetcher?: HttpsDownloadFetcher;
	readonly headers: Record<string, string>;
	readonly signal?: AbortSignal;
	readonly maxRedirects?: number;
	readonly method?: string;
	readonly validateRedirect?: (location: string, currentUrl: URL) => URL | Promise<URL>;
	readonly missingLocationError?: (currentUrl: URL, status: number) => Error;
	readonly tooManyRedirectsError?: (startUrl: URL, maxRedirects: number) => Error;
}

export { REDIRECT_STATUSES };

const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 4096;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_USER_AGENT = "pi-node-runtime/1.0";
const SENSITIVE_REDIRECT_HEADERS = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key"]);

const BLOCKED_HOSTNAMES = new Set([
	"localhost",
	"localhost.localdomain",
	"ip6-localhost",
	"ip6-loopback",
	"metadata.google.internal",
	"metadata.goog",
	"metadata",
	"instance-data",
]);

export function stripSensitiveRedirectHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(headers).filter(([key]) => !SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())),
	);
}

/** Parse a user-supplied download URL; only credential-free `https:` URLs are accepted. */
export function parseHttpsUrl(value: string, base?: URL): URL {
	const url = value.length <= MAX_URL_LENGTH ? URL.parse(value.trim(), base?.href) : null;
	if (url?.protocol !== "https:" || !url.hostname || url.username || url.password)
		throw new Error("Only https:// URLs without credentials can be downloaded");
	return url;
}

/** Validate a credential-free public `https:` URL and reject private/local hostnames and IPs. */
export function assertSafeHttpsUrl(rawUrl: string, base?: URL): URL {
	const trimmed = rawUrl.trim();
	if (!trimmed || trimmed.length > MAX_URL_LENGTH) throw new Error("URL is empty or exceeds maximum length.");
	let parsed: URL;
	try {
		parsed = base ? new URL(trimmed, base) : new URL(trimmed);
	} catch {
		throw new Error(`Invalid URL: ${trimmed}`);
	}
	if (parsed.protocol !== "https:")
		throw new Error(`Only https:// URLs are allowed (got ${parsed.protocol}).`);
	if (parsed.username || parsed.password) throw new Error("URLs with embedded credentials are not allowed.");
	const host = normalizeHostname(parsed.hostname);
	if (!host) throw new Error("URL must include a non-empty hostname.");
	if (
		BLOCKED_HOSTNAMES.has(host) ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	) {
		throw new Error(`Refused private or local hostname: ${host}`);
	}
	if (isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
		throw new Error(`Refused private, loopback, or metadata IP address: ${host}`);
	}
	return parsed;
}

/**
 * Accepts only public http(s) URLs: the host and every address it resolves to must be public or
 * inside `allowRanges`.
 */
export async function assertPublicUrl(rawUrl: string, allowRanges: readonly Cidr[] = []): Promise<URL> {
	const url = new URL(rawUrl);
	if (url.protocol !== "http:" && url.protocol !== "https:")
		throw new Error(`fetch_content only supports http:// and https:// URLs (got ${url.protocol})`);
	if (url.username || url.password) throw new Error("URL must not contain credentials");
	const host = normalizeHostname(url.hostname);
	if (isIP(host)) {
		if (!isAllowedIp(host, allowRanges)) throw new Error(`Blocked URL: private address ${host}`);
		return url;
	}
	let addresses: string[];
	try {
		addresses = (await dns.promises.lookup(host, { all: true })).map((entry) => entry.address);
	} catch {
		throw new Error(`Could not resolve host: ${url.hostname}`);
	}
	if (addresses.length === 0 || addresses.some((addr) => !isAllowedIp(addr, allowRanges)))
		throw new Error(`Blocked URL: ${url.hostname} resolves to a non-public address`);
	return url;
}

/** Follow manual redirects up to `maxRedirects`, validating every hop via `validateRedirect`. */
export async function followRedirects(
	start: URL,
	options: FollowRedirectsOptions,
): Promise<{ response: BoundedResponse; url: URL }> {
	const fetcher = options.fetcher ?? fetch;
	const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
	const validate = options.validateRedirect ?? ((loc: string, base: URL) => assertSafeHttpsUrl(loc, base));
	let url = start;
	let crossedOrigin = false;
	for (let hop = 0; ; hop++) {
		options.signal?.throwIfAborted();
		const headers = crossedOrigin ? stripSensitiveRedirectHeaders(options.headers) : options.headers;
		const response = await fetcher(url.href, {
			...(options.method ? { method: options.method } : {}),
			...(options.signal ? { signal: options.signal } : {}),
			headers,
			redirect: "manual",
		});
		const status = response.status ?? 0;
		if (!REDIRECT_STATUSES.has(status)) return { response, url };
		const location = response.headers?.get("location")?.trim();
		await response.body?.cancel().catch(() => undefined);
		if (!location) {
			throw options.missingLocationError?.(url, status) ?? new Error("Download redirect is invalid");
		}
		if (hop === maxRedirects) {
			throw options.tooManyRedirectsError?.(start, maxRedirects) ?? new Error("Download redirect is invalid");
		}
		const nextUrl = await validate(location, url);
		if (url.protocol === "https:" && nextUrl.protocol === "http:") {
			throw new Error(`Refused HTTPS to HTTP redirect downgrade from ${url.href}`);
		}
		if (nextUrl.origin !== url.origin) crossedOrigin = true;
		url = nextUrl;
	}
}

async function readStreamLimitedBuffer(response: Response, maxBytes: number): Promise<Buffer> {
	const declared = Number(response.headers.get("content-length"));
	if (declared > maxBytes) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(`Remote file exceeds ${maxBytes} byte limit`);
	}
	const reader = response.body?.getReader();
	if (!reader) {
		const buf = Buffer.from(await response.arrayBuffer());
		if (buf.byteLength > maxBytes) throw new Error(`Remote file exceeds ${maxBytes} byte limit`);
		return buf;
	}
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return Buffer.concat(chunks, total);
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error(`Remote file exceeds ${maxBytes} byte limit`);
			}
			chunks.push(Buffer.from(value));
		}
	} finally {
		reader.releaseLock();
	}
}

type BufferOutcome = { kind: "redirect"; location?: string } | { kind: "ok"; buffer: Buffer };

/** Fetch a bounded HTTPS buffer with DNS-pinned SSRF protection and hop-by-hop redirect validation. */
export async function fetchSafeHttpsBuffer(
	rawUrl: string,
	maxBytes: number,
	fetchImpl: typeof fetch,
	lookupImpl?: DnsLookupFn,
	requestImpl: typeof httpsRequest = httpsRequest,
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
	userAgent: string = DEFAULT_USER_AGENT,
): Promise<{ buffer: Buffer; finalUrl: string }> {
	const usePinnedHttps = fetchImpl === globalThis.fetch;
	const resolver: DnsLookupFn | undefined =
		lookupImpl ??
		(usePinnedHttps ? (host) => dns.promises.lookup(host, { all: true, verbatim: true }) : undefined);

	let current = assertSafeHttpsUrl(rawUrl);
	for (let hop = 0; ; hop += 1) {
		const host = normalizeHostname(current.hostname);
		const pinned = resolver ? await resolvePinnedAddress(host, resolver) : undefined;
		let outcome: BufferOutcome;
		if (usePinnedHttps && pinned) {
			const res = await requestPinnedHttps(current, pinned, {
				maxBytes,
				timeoutMs,
				requestImpl,
				headers: { "user-agent": userAgent },
			});
			if (res.kind === "redirect") outcome = { kind: "redirect", location: res.location };
			else if (res.status < 200 || res.status >= 300)
				throw new Error(`HTTP ${res.status} fetching ${current.href}`);
			else outcome = { kind: "ok", buffer: res.body };
		} else {
			const response = await fetchImpl(current.href, {
				redirect: "manual",
				headers: { "user-agent": userAgent },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (REDIRECT_STATUSES.has(response.status)) {
				const location = response.headers.get("location") ?? undefined;
				await response.body?.cancel().catch(() => undefined);
				outcome = { kind: "redirect", location };
			} else if (!response.ok) {
				await response.body?.cancel().catch(() => undefined);
				throw new Error(`HTTP ${response.status} fetching ${current.href}`);
			} else {
				outcome = { kind: "ok", buffer: await readStreamLimitedBuffer(response, maxBytes) };
			}
		}
		if (outcome.kind === "redirect") {
			if (!outcome.location || hop >= MAX_REDIRECTS)
				throw new Error(`Refused invalid or excessive redirect from ${current.href}`);
			current = assertSafeHttpsUrl(outcome.location, current);
			continue;
		}
		return { buffer: outcome.buffer, finalUrl: current.href };
	}
}

/** Fetch a bounded HTTPS UTF-8 text response with DNS-pinned SSRF protection. */
export async function fetchSafeHttpsText(
	rawUrl: string,
	maxBytes: number,
	fetchImpl: typeof fetch,
	lookupImpl?: DnsLookupFn,
	requestImpl: typeof httpsRequest = httpsRequest,
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
	userAgent: string = DEFAULT_USER_AGENT,
): Promise<{ text: string; finalUrl: string }> {
	const { buffer, finalUrl } = await fetchSafeHttpsBuffer(
		rawUrl,
		maxBytes,
		fetchImpl,
		lookupImpl,
		requestImpl,
		timeoutMs,
		userAgent,
	);
	return { text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer), finalUrl };
}
