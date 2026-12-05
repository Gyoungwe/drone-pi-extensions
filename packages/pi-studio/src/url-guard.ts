import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 4096;
const DEFAULT_TIMEOUT_MS = 10_000;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/iu;

const BLOCKED_HOSTNAMES = new Set([
	"localhost",
	"localhost.localdomain",
	"ip6-localhost",
	"ip6-loopback",
	"metadata.google.internal",
	"metadata",
]);

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

interface PinnedAddress {
	address: string;
	family: 4 | 6;
}

type PinnedHttpsOutcome = { kind: "redirect"; location?: string } | { kind: "ok"; text: string };

function normalizeHostname(rawHost: string): string {
	const lower = rawHost.toLowerCase().replace(/\.+$/u, "");
	return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
	const parts = ip.split(".");
	if (parts.length !== 4) return undefined;
	const nums = parts.map(Number);
	if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
	return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function isBlockedIpv4(ip: string): boolean {
	const octets = parseIpv4Octets(ip);
	if (!octets) return true;
	const [a, b, c] = octets;
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
	if (a === 169 && b === 254) return true; // Link-local & cloud metadata
	if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
	if (a === 192 && b === 168) return true; // RFC1918
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
	if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
	if (a >= 224) return true; // Multicast & reserved
	return false;
}

function parseIpv6Half(part: string, allowIpv4Tail: boolean): number[] | undefined {
	if (part === "") return [];
	const segments = part.split(":");
	const groups: number[] = [];
	for (let i = 0; i < segments.length; i += 1) {
		const seg = segments[i] ?? "";
		if (allowIpv4Tail && i === segments.length - 1 && seg.includes(".")) {
			const octets = parseIpv4Octets(seg);
			if (!octets) return undefined;
			groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
			continue;
		}
		if (!HEX_GROUP_RE.test(seg)) return undefined;
		groups.push(Number.parseInt(seg, 16));
	}
	return groups;
}

function parseIpv6Groups(rawIp: string): number[] | undefined {
	const halves = rawIp.split("::");
	if (halves.length > 2) return undefined;
	if (halves.length === 1) {
		const groups = parseIpv6Half(halves[0] ?? "", true);
		return groups && groups.length === 8 ? groups : undefined;
	}
	const left = parseIpv6Half(halves[0] ?? "", false);
	const right = parseIpv6Half(halves[1] ?? "", true);
	if (!left || !right) return undefined;
	const missing = 8 - (left.length + right.length);
	if (missing < 1) return undefined;
	return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(ip: string): boolean {
	const groups = parseIpv6Groups(ip);
	if (!groups) return true;
	const [g0 = 0, g1 = 0, g2 = 0] = groups;
	// Allow only global unicast 2000::/3 minus Teredo, Benchmarking, ORCHID/ORCHIDv2, Documentation, and 6to4.
	if (g0 < 0x2000 || g0 > 0x3fff || g0 === 0x2002) return true;
	if (g0 === 0x2001) {
		if (g1 === 0x0000 || g1 === 0x0db8) return true;
		if (g1 === 0x0002 && g2 === 0x0000) return true;
		if ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020) return true;
	}
	return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
	const ip = normalizeHostname(rawIp).split("%")[0] ?? "";
	const family = isIP(ip);
	if (family === 4) return isBlockedIpv4(ip);
	if (family === 6) return isBlockedIpv6(ip);
	return false;
}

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

async function resolvePinnedAddress(host: string, lookupImpl: DnsLookupFn): Promise<PinnedAddress> {
	const directFamily = isIP(host);
	if (directFamily === 4 || directFamily === 6) {
		if (isPrivateOrReservedIp(host))
			throw new Error(`Refused private, loopback, or metadata IP address: ${host}`);
		return { address: host, family: directFamily };
	}
	const records = await lookupImpl(host);
	if (records.length === 0) throw new Error(`DNS resolution returned no addresses for ${host}`);
	let pinned: PinnedAddress | undefined;
	for (const record of records) {
		const addr = normalizeHostname(record.address).split("%")[0] ?? "";
		const fam = isIP(addr);
		if ((fam !== 4 && fam !== 6) || isPrivateOrReservedIp(addr)) {
			throw new Error(`Refused hostname ${host} resolving to private/reserved IP ${record.address}`);
		}
		if (!pinned) pinned = { address: addr, family: fam };
	}
	if (!pinned) throw new Error(`DNS resolution returned no valid addresses for ${host}`);
	return pinned;
}

async function readStreamLimited(response: Response, maxBytes: number): Promise<string> {
	const declaredLength = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(`Remote file exceeds ${maxBytes} byte limit (${declaredLength} bytes)`);
	}
	if (!response.body) {
		const arrayBuffer = await response.arrayBuffer();
		if (arrayBuffer.byteLength > maxBytes) {
			throw new Error(`Remote file exceeds ${maxBytes} byte limit (${arrayBuffer.byteLength} bytes)`);
		}
		return Buffer.from(arrayBuffer).toString("utf8");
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

function readIncomingLimited(
	res: IncomingMessage,
	maxBytes: number,
	onResolve: (text: string) => void,
	onReject: (error: Error) => void,
): void {
	const declaredLength = Number(res.headers["content-length"] ?? "0");
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
		res.destroy();
		onReject(new Error(`Remote file exceeds ${maxBytes} byte limit (${declaredLength} bytes)`));
		return;
	}
	const chunks: Buffer[] = [];
	let total = 0;
	res.on("data", (chunk: Buffer | string) => {
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		total += buf.byteLength;
		if (total > maxBytes) {
			res.destroy();
			onReject(new Error(`Remote file exceeds ${maxBytes} byte limit`));
			return;
		}
		chunks.push(buf);
	});
	res.on("end", () => onResolve(Buffer.concat(chunks, total).toString("utf8")));
	res.on("error", (err) => onReject(err instanceof Error ? err : new Error(String(err))));
}

function buildPinnedLookup(pinned: PinnedAddress): NonNullable<RequestOptions["lookup"]> {
	return ((
		_host: string,
		opts: { all?: boolean } | number | undefined,
		cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
	) => {
		if (opts && typeof opts === "object" && opts.all) {
			cb(null, [{ address: pinned.address, family: pinned.family }]);
		} else {
			cb(null, pinned.address, pinned.family);
		}
	}) as NonNullable<RequestOptions["lookup"]>;
}

function requestPinnedHttps(
	url: URL,
	pinned: PinnedAddress,
	maxBytes: number,
	timeoutMs: number,
	requestImpl: typeof httpsRequest,
): Promise<PinnedHttpsOutcome> {
	return new Promise((resolveOutcome, rejectOutcome) => {
		let settled = false;
		let activeRes: IncomingMessage | undefined;
		const settle = (outcome?: PinnedHttpsOutcome, error?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (error) rejectOutcome(error);
			else if (outcome) resolveOutcome(outcome);
		};
		const host = normalizeHostname(url.hostname);
		const req = requestImpl(
			{
				hostname: host,
				port: url.port ? Number(url.port) : 443,
				path: `${url.pathname}${url.search}`,
				method: "GET",
				headers: { host: url.host },
				servername: isIP(host) === 0 ? host : undefined,
				lookup: buildPinnedLookup(pinned),
				timeout: timeoutMs,
			},
			(res) => {
				activeRes = res;
				const status = res.statusCode ?? 0;
				if (REDIRECT_STATUSES.has(status)) {
					const rawLoc = res.headers.location;
					res.destroy();
					settle({ kind: "redirect", location: Array.isArray(rawLoc) ? rawLoc[0] : rawLoc });
					return;
				}
				if (status < 200 || status >= 300) {
					res.destroy();
					settle(undefined, new Error(`HTTP ${status} fetching ${url.href}`));
					return;
				}
				readIncomingLimited(
					res,
					maxBytes,
					(text) => settle({ kind: "ok", text }),
					(e) => settle(undefined, e),
				);
			},
		);
		const timer = setTimeout(() => {
			const timeoutErr = new Error(`HTTPS request timed out after ${timeoutMs}ms`);
			req.destroy(timeoutErr);
			activeRes?.destroy(timeoutErr);
			settle(undefined, timeoutErr);
		}, timeoutMs);
		req.on("error", (err) => settle(undefined, err instanceof Error ? err : new Error(String(err))));
		req.end();
	});
}

async function fetchViaCustomImpl(
	url: URL,
	maxBytes: number,
	timeoutMs: number,
	fetchImpl: typeof fetch,
): Promise<PinnedHttpsOutcome> {
	const response = await fetchImpl(url.href, {
		redirect: "manual",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (REDIRECT_STATUSES.has(response.status)) {
		const location = response.headers.get("location") ?? undefined;
		await response.body?.cancel().catch(() => undefined);
		return { kind: "redirect", location };
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(`HTTP ${response.status} fetching ${url.href}`);
	}
	return { kind: "ok", text: await readStreamLimited(response, maxBytes) };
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
		const outcome =
			usePinnedHttps && pinned
				? await requestPinnedHttps(current, pinned, maxBytes, timeoutMs, requestImpl)
				: await fetchViaCustomImpl(current, maxBytes, timeoutMs, fetchImpl);
		if (outcome.kind === "redirect") {
			if (!outcome.location || hop >= MAX_REDIRECTS) {
				throw new Error(`Refused invalid or excessive redirect from ${current.href}`);
			}
			current = assertSafeHttpsUrl(outcome.location, current);
			continue;
		}
		return { text: outcome.text, finalUrl: current.href };
	}
}
