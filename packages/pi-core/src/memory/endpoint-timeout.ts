export const REMOTE_SUMMARY_TIMEOUT_MS = 20_000;
export const LOCAL_SUMMARY_TIMEOUT_MS = 90_000;
/** Bounds for `pi-core.summaryTimeoutMs`; Node's timers fire after 1 ms above 2^31-1 and throw above 2^32-1. */
export const MIN_CUSTOM_SUMMARY_TIMEOUT_MS = 1_000;
export const MAX_CUSTOM_SUMMARY_TIMEOUT_MS = 600_000;

function parseIpv4(host: string): readonly [number, number, number, number] | null {
	const parts = host.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const value = Number(part);
		if (!Number.isInteger(value) || value < 0 || value > 255) return null;
		octets.push(value);
	}
	const [a, b, c, d] = octets;
	if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
	return [a, b, c, d];
}

function isLocalOrPrivateIpv4(a: number, b: number): boolean {
	if (a === 127) return true; // 127.0.0.0/8 loopback
	if (a === 10) return true; // 10.0.0.0/8 RFC1918
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
	if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / EasyTier
	return false;
}

function parseMappedIpv4FromIpv6(ipv6: string): readonly [number, number] | null {
	if (!ipv6.startsWith("::ffff:")) return null;
	const suffix = ipv6.slice("::ffff:".length);
	const dotted = parseIpv4(suffix);
	if (dotted) return [dotted[0], dotted[1]];
	const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
	if (!hexMatch?.[1]) return null;
	const hi = Number.parseInt(hexMatch[1], 16);
	return [(hi >> 8) & 0xff, hi & 0xff];
}

/**
 * Strictly determines whether a model baseUrl points to a local, LAN (RFC1918),
 * or CGNAT/EasyTier (100.64.0.0/10) inference endpoint using `new URL()`.
 */
export function isLocalInferenceEndpoint(baseUrl: string | undefined | null): boolean {
	if (typeof baseUrl !== "string" || !baseUrl.trim()) return false;
	let parsed: URL;
	try {
		parsed = new URL(baseUrl.trim());
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	const rawHost = parsed.hostname.toLowerCase();
	if (!rawHost) return false;

	if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
		const ipv6 = rawHost.slice(1, -1);
		if (ipv6 === "::1") return true;
		const mapped = parseMappedIpv4FromIpv6(ipv6);
		return mapped ? isLocalOrPrivateIpv4(mapped[0], mapped[1]) : false;
	}

	if (rawHost === "localhost") return true;
	const ipv4 = parseIpv4(rawHost);
	return ipv4 ? isLocalOrPrivateIpv4(ipv4[0], ipv4[1]) : false;
}

/**
 * Resolves the memory observation summary timeout:
 * custom timeout within [1s, 10min] > local/LAN 90s > remote cloud 20s; out-of-range values are ignored.
 */
export function resolveSummaryTimeoutMs(
	baseUrl: string | undefined | null,
	customTimeoutMs?: unknown,
): number {
	if (
		typeof customTimeoutMs === "number" &&
		customTimeoutMs >= MIN_CUSTOM_SUMMARY_TIMEOUT_MS &&
		customTimeoutMs <= MAX_CUSTOM_SUMMARY_TIMEOUT_MS
	) {
		return Math.trunc(customTimeoutMs);
	}
	return isLocalInferenceEndpoint(baseUrl) ? LOCAL_SUMMARY_TIMEOUT_MS : REMOTE_SUMMARY_TIMEOUT_MS;
}
