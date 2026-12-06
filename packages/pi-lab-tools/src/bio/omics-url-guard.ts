/**
 * SSRF and hop-by-hop redirect guard for `omics_fetch` outbound HTTPS requests.
 */

import type { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
	type DnsLookupFn,
	isPublicIp,
	normalizeHostname,
	requestPinnedHttps,
	resolvePinnedAddress,
} from "@gyoungwe/node-runtime/url-guard";
import type { TextFetcher } from "./omics-manifest.js";

export type OmicsAssertUrl = (rawUrl: string) => Promise<URL>;

export const ALLOWED_OMICS_DOMAINS = ["ebi.ac.uk", "ncbi.nlm.nih.gov", "ddbj.nig.ac.jp"] as const;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const STRIP_ON_CROSS_ORIGIN = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key"]);

export const isPublicOmicsIp = isPublicIp;

function hostMatchesAllowed(host: string, allowed: readonly string[]): boolean {
	return allowed.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function validateOmicsUrlSyntax(
	rawUrl: string,
	options: { allowedHosts?: readonly string[]; requireAllowedDomain?: boolean },
): { url: URL; host: string } {
	const url = new URL(rawUrl);
	if (url.protocol !== "https:") {
		throw new Error(`Blocked omics URL: only https:// is allowed (got ${url.protocol})`);
	}
	if (url.username || url.password) throw new Error("Blocked omics URL: credentials are not allowed");
	const host = normalizeHostname(url.hostname);
	if (isIP(host)) {
		if (!isPublicIp(host)) throw new Error(`Blocked omics URL: private address ${host}`);
		if (options.requireAllowedDomain !== false) {
			throw new Error(`Blocked omics URL: literal IP host ${host} is not an allowed omics domain`);
		}
		return { url, host };
	}
	const allowed = options.allowedHosts?.length
		? [...ALLOWED_OMICS_DOMAINS, ...options.allowedHosts.map((h) => h.toLowerCase())]
		: ALLOWED_OMICS_DOMAINS;
	if (options.requireAllowedDomain !== false && !hostMatchesAllowed(host, allowed)) {
		throw new Error(`Blocked omics URL: host ${host} is not in allowed omics domains`);
	}
	return { url, host };
}

export async function assertSafeOmicsUrl(
	rawUrl: string,
	options: {
		allowedHosts?: readonly string[];
		requireAllowedDomain?: boolean;
		lookupImpl?: DnsLookupFn;
	} = {},
): Promise<URL> {
	const { url, host } = validateOmicsUrlSyntax(rawUrl, options);
	if (isIP(host)) return url;
	try {
		await resolvePinnedAddress(host, options.lookupImpl);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		throw new Error(
			msg.includes("private") || msg.includes("reserved")
				? `Blocked omics URL: ${host} resolves to a non-public address`
				: `Blocked omics URL: could not resolve host ${host}`,
		);
	}
	return url;
}

const stripCrossOriginHeaders = (headers: Record<string, string>): Record<string, string> =>
	Object.fromEntries(Object.entries(headers).filter(([k]) => !STRIP_ON_CROSS_ORIGIN.has(k.toLowerCase())));

function headersFromIncoming(raw: Record<string, string | string[] | undefined>): Headers {
	const out = new Headers();
	for (const [k, v] of Object.entries(raw))
		if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(", ") : v);
	return out;
}

export async function fetchOmicsGuarded(options: {
	url: string;
	headers: Record<string, string>;
	fetchFn: typeof globalThis.fetch;
	assertUrl?: OmicsAssertUrl;
	allowedHosts?: readonly string[];
	signal?: AbortSignal;
	lookupImpl?: DnsLookupFn;
	requestImpl?: typeof httpsRequest;
}): Promise<Response> {
	const { fetchFn, signal, allowedHosts, lookupImpl, requestImpl } = options;
	const usePinned = !options.assertUrl && (fetchFn === globalThis.fetch || Boolean(requestImpl));
	const checkUrl = async (rawUrl: string, requireAllowedDomain: boolean) => {
		if (options.assertUrl) return { url: await options.assertUrl(rawUrl), pinned: undefined };
		const { url, host } = validateOmicsUrlSyntax(rawUrl, { allowedHosts, requireAllowedDomain });
		const pinned = await resolvePinnedAddress(host, lookupImpl);
		return { url, pinned };
	};
	let { url: current, pinned } = await checkUrl(options.url, true);
	let currentHeaders = { ...options.headers };
	for (let hop = 0; ; hop++) {
		let location: string | null | undefined;
		if (usePinned && pinned && current.protocol === "https:") {
			const outcome = await requestPinnedHttps(current, pinned, {
				headers: currentHeaders,
				signal,
				requestImpl,
			});
			if (outcome.kind === "ok") {
				return new Response(new Uint8Array(outcome.body), {
					status: outcome.status,
					headers: headersFromIncoming(outcome.headers),
				});
			}
			location = outcome.location;
		} else {
			const res = await fetchFn(current.href, {
				method: "GET",
				headers: currentHeaders,
				redirect: "manual",
				signal,
			});
			if (!REDIRECT_STATUSES.has(res.status)) return res;
			location = res.headers.get("location");
			await res.body?.cancel().catch(() => undefined);
		}
		if (!location) throw new Error(`Redirect without Location from ${current.href}`);
		if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects (max ${MAX_REDIRECTS}) for ${options.url}`);
		const next = await checkUrl(new URL(location, current).href, false);
		if (next.url.origin !== current.origin) currentHeaders = stripCrossOriginHeaders(currentHeaders);
		current = next.url;
		pinned = next.pinned;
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
