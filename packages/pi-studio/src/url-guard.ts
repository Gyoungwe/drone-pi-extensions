import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
	normalizeHostname,
	requestPinnedHttps,
	resolvePinnedAddress,
	isPrivateOrReservedIp as runtimeIsPrivateOrReservedIp,
} from "@gyoungwe/node-runtime/url-guard";

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
export const isPrivateOrReservedIp: (rawIp: string) => boolean = runtimeIsPrivateOrReservedIp;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 4096;
const DEFAULT_TIMEOUT_MS = 10_000;

const BLOCKED_HOSTNAMES = new Set([
	"localhost",
	"localhost.localdomain",
	"ip6-localhost",
	"ip6-loopback",
	"metadata.google.internal",
	"metadata",
]);

type TextOutcome = { kind: "redirect"; location?: string } | { kind: "ok"; text: string };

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

async function readStreamLimited(response: Response, maxBytes: number): Promise<string> {
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(`Remote file exceeds ${maxBytes} byte limit (${declared} bytes)`);
	}
	if (!response.body) {
		const buf = await response.arrayBuffer();
		if (buf.byteLength > maxBytes)
			throw new Error(`Remote file exceeds ${maxBytes} byte limit (${buf.byteLength} bytes)`);
		return Buffer.from(buf).toString("utf8");
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error(`Remote file exceeds ${maxBytes} byte limit`);
			}
			chunks.push(value);
		}
		return Buffer.concat(chunks, total).toString("utf8");
	} finally {
		reader.releaseLock();
	}
}

export async function fetchSafeHttpsText(
	rawUrl: string,
	maxBytes: number,
	fetchImpl: typeof fetch,
	lookupImpl?: DnsLookupFn,
	requestImpl: typeof httpsRequest = httpsRequest,
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ text: string; finalUrl: string }> {
	const usePinnedHttps = fetchImpl === globalThis.fetch;
	const resolver: DnsLookupFn | undefined =
		lookupImpl ?? (usePinnedHttps ? (host) => lookup(host, { all: true, verbatim: true }) : undefined);

	let current = assertSafeHttpsUrl(rawUrl);
	for (let hop = 0; ; hop += 1) {
		const host = normalizeHostname(current.hostname);
		const pinned = resolver ? await resolvePinnedAddress(host, resolver) : undefined;
		let outcome: TextOutcome;
		if (usePinnedHttps && pinned) {
			const res = await requestPinnedHttps(current, pinned, { maxBytes, timeoutMs, requestImpl });
			if (res.kind === "redirect") outcome = { kind: "redirect", location: res.location };
			else if (res.status < 200 || res.status >= 300)
				throw new Error(`HTTP ${res.status} fetching ${current.href}`);
			else outcome = { kind: "ok", text: res.body.toString("utf8") };
		} else {
			const response = await fetchImpl(current.href, {
				redirect: "manual",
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
				outcome = { kind: "ok", text: await readStreamLimited(response, maxBytes) };
			}
		}
		if (outcome.kind === "redirect") {
			if (!outcome.location || hop >= MAX_REDIRECTS)
				throw new Error(`Refused invalid or excessive redirect from ${current.href}`);
			current = assertSafeHttpsUrl(outcome.location, current);
			continue;
		}
		return { text: outcome.text, finalUrl: current.href };
	}
}
