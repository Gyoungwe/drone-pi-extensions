/**
 * SSRF and hop-by-hop redirect guard for `omics_fetch` outbound HTTPS requests.
 */

import dns from "node:dns";
import { isIP } from "node:net";
import type { TextFetcher } from "./omics-manifest.js";

export type OmicsAssertUrl = (rawUrl: string) => Promise<URL>;

export const ALLOWED_OMICS_DOMAINS = ["ebi.ac.uk", "ncbi.nlm.nih.gov", "ddbj.nig.ac.jp"] as const;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const STRIP_ON_CROSS_ORIGIN = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key"]);

function isPublicV4(ip: string): boolean {
	const [a = 0, b = 0] = ip.split(".").map(Number);
	if (a === 0 || a === 10 || a === 127) return false;
	if (a === 100 && b >= 64 && b <= 127) return false;
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && (b === 0 || b === 168)) return false;
	return a < 224;
}

export function isPublicOmicsIp(ip: string): boolean {
	if (isIP(ip) === 4) return isPublicV4(ip);
	if (isIP(ip) !== 6) return false;
	const lower = ip.toLowerCase();
	if (lower === "::" || lower === "::1") return false;
	if (lower.startsWith("::ffff:")) {
		const mapped = lower.slice(7);
		if (isIP(mapped) === 4) return isPublicV4(mapped);
	}
	const firstHex = lower.split(":")[0] || "0";
	const first = Number.parseInt(firstHex, 16);
	if (!Number.isFinite(first)) return false;
	if (first >= 0xff00 || (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00) return false;
	if ((first & 0xffc0) === 0xfec0) return false;
	if (lower.startsWith("2002:") || lower.startsWith("64:ff9b:") || lower.startsWith("2001:0:")) return false;
	return true;
}

function hostMatchesAllowed(host: string, allowed: readonly string[]): boolean {
	return allowed.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export async function assertSafeOmicsUrl(
	rawUrl: string,
	options: { allowedHosts?: readonly string[]; requireAllowedDomain?: boolean } = {},
): Promise<URL> {
	const url = new URL(rawUrl);
	if (url.protocol !== "https:") {
		throw new Error(`Blocked omics URL: only https:// is allowed (got ${url.protocol})`);
	}
	if (url.username || url.password) throw new Error("Blocked omics URL: credentials are not allowed");
	const host = (url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname).toLowerCase();
	if (isIP(host)) {
		if (!isPublicOmicsIp(host)) throw new Error(`Blocked omics URL: private address ${host}`);
		if (options.requireAllowedDomain !== false) {
			throw new Error(`Blocked omics URL: literal IP host ${host} is not an allowed omics domain`);
		}
		return url;
	}
	const allowed = options.allowedHosts?.length
		? [...ALLOWED_OMICS_DOMAINS, ...options.allowedHosts.map((h) => h.toLowerCase())]
		: ALLOWED_OMICS_DOMAINS;
	if (options.requireAllowedDomain !== false && !hostMatchesAllowed(host, allowed)) {
		throw new Error(`Blocked omics URL: host ${host} is not in allowed omics domains`);
	}
	let addresses: string[];
	try {
		addresses = (await dns.promises.lookup(host, { all: true })).map((entry) => entry.address);
	} catch {
		throw new Error(`Blocked omics URL: could not resolve host ${host}`);
	}
	if (!addresses.length || addresses.some((addr) => !isPublicOmicsIp(addr))) {
		throw new Error(`Blocked omics URL: ${host} resolves to a non-public address`);
	}
	return url;
}

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
	const next: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (!STRIP_ON_CROSS_ORIGIN.has(key.toLowerCase())) next[key] = value;
	}
	return next;
}

export async function fetchOmicsGuarded(options: {
	url: string;
	headers: Record<string, string>;
	fetchFn: typeof globalThis.fetch;
	assertUrl?: OmicsAssertUrl;
	allowedHosts?: readonly string[];
	signal?: AbortSignal;
}): Promise<Response> {
	const { fetchFn, signal, allowedHosts } = options;
	const checkInitial: OmicsAssertUrl =
		options.assertUrl ?? ((u) => assertSafeOmicsUrl(u, { allowedHosts, requireAllowedDomain: true }));
	const checkRedirect: OmicsAssertUrl =
		options.assertUrl ?? ((u) => assertSafeOmicsUrl(u, { requireAllowedDomain: false }));
	let current = await checkInitial(options.url);
	let currentHeaders = { ...options.headers };
	for (let hop = 0; ; hop++) {
		const res = await fetchFn(current.href, {
			method: "GET",
			headers: currentHeaders,
			redirect: "manual",
			signal,
		});
		if (!REDIRECT_STATUSES.has(res.status)) return res;
		const location = res.headers.get("location");
		await res.body?.cancel().catch(() => undefined);
		if (!location) throw new Error(`Redirect without Location from ${current.href} (HTTP ${res.status})`);
		if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects (max ${MAX_REDIRECTS}) for ${options.url}`);
		const next = await checkRedirect(new URL(location, current).href);
		if (next.origin !== current.origin) currentHeaders = stripCrossOriginHeaders(currentHeaders);
		current = next;
	}
}

export function makeTextCaller(
	fetchFn: typeof globalThis.fetch,
	signal?: AbortSignal,
	assertUrl?: OmicsAssertUrl,
): TextFetcher {
	return async (url: string) => {
		const res = await fetchOmicsGuarded({
			url,
			headers: { "user-agent": "pi-lab-tools", accept: "application/json, text/plain, */*" },
			fetchFn,
			assertUrl,
			signal,
		});
		const text = await res.text();
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`${new URL(url).host} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
		}
		return text;
	};
}
