import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 4096;

const BLOCKED_HOSTNAMES = new Set([
	"localhost",
	"localhost.localdomain",
	"ip6-localhost",
	"ip6-loopback",
	"metadata.google.internal",
	"metadata",
]);

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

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

function parseMappedIpv4Hex(hexPart: string): string | undefined {
	const parts = hexPart.split(":");
	if (parts.length !== 2) return undefined;
	const hi = Number.parseInt(parts[0] ?? "", 16);
	const lo = Number.parseInt(parts[1] ?? "", 16);
	if (!Number.isFinite(hi) || !Number.isFinite(lo) || hi < 0 || hi > 0xffff || lo < 0 || lo > 0xffff) {
		return undefined;
	}
	return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
	const ip = normalizeHostname(rawIp).split("%")[0] ?? "";
	const family = isIP(ip);
	if (family === 4) return isBlockedIpv4(ip);
	if (family !== 6) return false;
	const lower = ip.toLowerCase();
	if (lower === "::" || lower === "::1" || lower === "0:0:0:0:0:0:0:1" || lower === "0:0:0:0:0:0:0:0") {
		return true;
	}
	if (lower.startsWith("::ffff:")) {
		const tail = lower.slice("::ffff:".length);
		if (isIP(tail) === 4) return isBlockedIpv4(tail);
		const dotted = parseMappedIpv4Hex(tail);
		return dotted ? isBlockedIpv4(dotted) : true;
	}
	const firstGroup = lower.split(":")[0] ?? "";
	const firstWord = Number.parseInt(firstGroup || "0", 16);
	if (Number.isNaN(firstWord)) return true;
	if ((firstWord & 0xfe00) === 0xfc00) return true; // Unique local fc00::/7
	if ((firstWord & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
	if ((firstWord & 0xff00) === 0xff00) return true; // Multicast ff00::/8
	return false;
}

export function assertSafeHttpsUrl(rawUrl: string, base?: URL): URL {
	const trimmed = rawUrl.trim();
	if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
		throw new Error("URL is empty or exceeds maximum length.");
	}
	let parsed: URL;
	try {
		parsed = base ? new URL(trimmed, base) : new URL(trimmed);
	} catch {
		throw new Error(`Invalid URL: ${trimmed}`);
	}
	if (parsed.protocol !== "https:") {
		throw new Error(`Only https:// URLs are allowed (got ${parsed.protocol}).`);
	}
	if (parsed.username || parsed.password) {
		throw new Error("URLs with embedded credentials are not allowed.");
	}
	const host = normalizeHostname(parsed.hostname);
	if (!host) {
		throw new Error("URL must include a non-empty hostname.");
	}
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

async function verifyDnsResolution(host: string, lookupImpl: DnsLookupFn): Promise<void> {
	if (isIP(host) !== 0) return;
	const records = await lookupImpl(host);
	if (records.length === 0) {
		throw new Error(`DNS resolution returned no addresses for ${host}`);
	}
	for (const record of records) {
		if (isPrivateOrReservedIp(record.address)) {
			throw new Error(`Refused hostname ${host} resolving to private/reserved IP ${record.address}`);
		}
	}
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

export async function fetchSafeHttpsText(
	rawUrl: string,
	maxBytes: number,
	fetchImpl: typeof fetch,
	lookupImpl?: DnsLookupFn,
): Promise<{ text: string; finalUrl: string }> {
	const resolver: DnsLookupFn | undefined =
		lookupImpl ??
		(fetchImpl === globalThis.fetch ? (host) => lookup(host, { all: true, verbatim: true }) : undefined);

	let current = assertSafeHttpsUrl(rawUrl);
	for (let hop = 0; ; hop += 1) {
		if (resolver) {
			await verifyDnsResolution(normalizeHostname(current.hostname), resolver);
		}
		const response = await fetchImpl(current.href, {
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		});
		if (REDIRECT_STATUSES.has(response.status)) {
			const location = response.headers.get("location");
			await response.body?.cancel().catch(() => undefined);
			if (!location || hop >= MAX_REDIRECTS) {
				throw new Error(`Refused invalid or excessive redirect from ${current.href}`);
			}
			current = assertSafeHttpsUrl(location, current);
			continue;
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			throw new Error(`HTTP ${response.status} fetching ${current.href}`);
		}
		const text = await readStreamLimited(response, maxBytes);
		return { text, finalUrl: current.href };
	}
}
