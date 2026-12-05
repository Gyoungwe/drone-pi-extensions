import dns from "node:dns";
import { isIP } from "node:net";

/**
 * SSRF guard for `fetch_content`, moved from Drone's `webfetch` (T768f). Only public http(s)
 * targets pass; every redirect hop is checked again by the caller.
 */

/** A parsed IPv4 CIDR; `base` is the address as a 32-bit integer. */
export interface Cidr {
	base: bigint;
	bits: number;
}

function v4ToInt(ip: string): bigint {
	return ip.split(".").reduce((acc, part) => (acc << 8n) | BigInt(Number(part)), 0n);
}

/** The IPv4 inside a v4-mapped IPv6 (`::ffff:` prefix), dotted or hex as resolvers print it. */
function v4FromMappedV6(ip6: string): string | undefined {
	const lower = ip6.toLowerCase();
	if (!lower.startsWith("::ffff:")) return undefined;
	const rest = lower.slice(7);
	if (rest.includes(".")) return rest;
	const hex = rest
		.split(":")
		.slice(-2)
		.map((group) => group.padStart(4, "0"))
		.join("");
	if (hex.length !== 8) return undefined;
	return [0, 2, 4, 6].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16)).join(".");
}

/** Expands a (compressed) IPv6 into 8 four-digit groups, converting a dotted v4 tail. */
function expandV6(ip6: string): string[] | undefined {
	let s = ip6.toLowerCase();
	if (s.includes(".")) {
		const idx = s.lastIndexOf(":");
		const v4 = s.slice(idx + 1);
		if (isIP(v4) !== 4) return undefined;
		const parts = v4.split(".").map(Number);
		const hi = (((parts[0] ?? 0) << 8) | (parts[1] ?? 0)).toString(16);
		const lo = (((parts[2] ?? 0) << 8) | (parts[3] ?? 0)).toString(16);
		s = `${s.slice(0, idx)}:${hi}:${lo}`;
	}
	const halves = s.split("::");
	if (halves.length > 2) return undefined;
	const left = halves[0] ? halves[0].split(":") : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = 8 - left.length - right.length;
	if (missing < 0 || (halves.length === 1 && missing !== 0)) return undefined;
	const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
	if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
	return groups.map((g) => g.padStart(4, "0"));
}

function v4FromLastGroups(g6: string, g7: string): string {
	const hex = `${g6}${g7}`;
	return [0, 2, 4, 6].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16)).join(".");
}

function isPublicV4(ip: string): boolean {
	const [a = 0, b = 0] = ip.split(".").map(Number);
	if (a === 0 || a === 10 || a === 127) return false;
	if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
	if (a === 169 && b === 254) return false; // link-local
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && (b === 0 || b === 168)) return false;
	return a < 224; // multicast and reserved
}

/**
 * Whether an address is public. Private, loopback, link-local, CGNAT, multicast and reserved
 * ranges are not, nor are IPv6 loopback, ULA, link-local, site-local and multicast, nor IPv4
 * embedded in v4-mapped, v4-compatible (::/96), NAT64 (64:ff9b::/32, which also covers the local-use
 * 64:ff9b:1::/48), 6to4 (2002::/16) or Teredo (2001:0::/32) forms.
 */
export function isPublicIp(ip: string): boolean {
	if (isIP(ip) === 4) return isPublicV4(ip);
	if (isIP(ip) !== 6) return false;
	const groups = expandV6(ip);
	if (!groups) return false;
	const first = Number.parseInt(groups[0] ?? "0", 16);
	if (first >= 0xff00) return false; // ff00::/8 multicast
	if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
	if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
	if ((first & 0xffc0) === 0xfec0) return false; // fec0::/10 site-local
	const [g0 = "0", g1 = "0", g2 = "0", g3 = "0", , , g6 = "0", g7 = "0"] = groups;
	// 6to4 (2002::/16) carries its IPv4 in groups 1-2; Teredo (2001:0::/32) the server in groups 2-3
	// and the client, bit-inverted, in groups 6-7.
	if (g0 === "2002") return isPublicV4(v4FromLastGroups(g1, g2));
	if (g0 === "2001" && g1 === "0000")
		return isPublicV4(v4FromLastGroups(g2, g3)) && isPublicV4(v4FromLastGroups(invert(g6), invert(g7)));
	const embedsV4 =
		(groups.slice(0, 5).every((g) => g === "0000") && (groups[5] === "0000" || groups[5] === "ffff")) ||
		(g0 === "0064" && g1 === "ff9b");
	return embedsV4 ? isPublicV4(v4FromLastGroups(g6, g7)) : true;
}

const invert = (group: string) => (0xffff ^ Number.parseInt(group, 16)).toString(16).padStart(4, "0");

/** Parses "a.b.c.d/n". */
export function parseCidr(cidr: string): Cidr {
	const [base, bitsPart] = cidr.split("/");
	const bits = Number(bitsPart);
	if (!bitsPart || !Number.isInteger(bits) || bits < 0 || bits > 32 || isIP(base ?? "") !== 4)
		throw new Error(`Invalid IPv4 CIDR: ${cidr}`);
	return { base: v4ToInt(base ?? ""), bits };
}

/** Whether an IPv4 (or v4-mapped IPv6) address lies in the range; other addresses never do. */
export function ipInCidr(ip: string, cidr: Cidr): boolean {
	const v4 = isIP(ip) === 4 ? ip : isIP(ip) === 6 ? v4FromMappedV6(ip) : undefined;
	if (!v4 || isIP(v4) !== 4) return false;
	const mask = cidr.bits === 0 ? 0n : (~0n << BigInt(32 - cidr.bits)) & 0xffffffffn;
	return (v4ToInt(v4) & mask) === (cidr.base & mask);
}

/**
 * 198.18.0.0/15 (RFC 2544 benchmarking): the default range of fake-ip DNS proxies such as
 * clash and sing-box. Nothing real is served there, and blocking it breaks every fetch behind
 * such a proxy, so it passes by default.
 */
export const FAKE_IP_CIDR: Cidr = { base: 0xc6120000n, bits: 15 };

type LookupCallback = (error: Error | null, address: string | dns.LookupAddress[], family?: number) => void;

/**
 * A `net.connect` lookup that refuses non-public addresses, so the address a socket connects to
 * is the one checked. This closes DNS rebinding between `assertPublicUrl` and the connection.
 */
export function guardedLookup(allowRanges: readonly Cidr[]) {
	const allowed = (addr: string) => isPublicIp(addr) || allowRanges.some((cidr) => ipInCidr(addr, cidr));
	return (hostname: string, options: dns.LookupOptions, callback: LookupCallback) => {
		dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
			if (error) return callback(error, []);
			const blocked = addresses.find((entry) => !allowed(entry.address));
			if (blocked || addresses.length === 0)
				return callback(
					new Error(`Blocked URL: ${hostname} resolves to a non-public address ${blocked?.address ?? ""}`),
					[],
				);
			const [first] = addresses;
			if (options.all || !first) callback(null, addresses);
			else callback(null, first.address, first.family);
		});
	};
}

/**
 * Accepts only public http(s) URLs: the host and every address it resolves to must be public or
 * inside `allowRanges`. The connection resolves again through `guardedLookup`.
 */
export async function assertPublicUrl(rawUrl: string, allowRanges: readonly Cidr[] = []): Promise<URL> {
	const allowed = (addr: string) => isPublicIp(addr) || allowRanges.some((cidr) => ipInCidr(addr, cidr));
	const url = new URL(rawUrl);
	if (url.protocol !== "http:" && url.protocol !== "https:")
		throw new Error(`fetch_content only supports http:// and https:// URLs (got ${url.protocol})`);
	if (url.username || url.password) throw new Error("URL must not contain credentials");
	const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
	if (isIP(host)) {
		if (!allowed(host)) throw new Error(`Blocked URL: private address ${host}`);
		return url;
	}
	let addresses: string[];
	try {
		addresses = (await dns.promises.lookup(host, { all: true })).map((entry) => entry.address);
	} catch {
		throw new Error(`Could not resolve host: ${url.hostname}`);
	}
	if (addresses.length === 0 || addresses.some((addr) => !allowed(addr)))
		throw new Error(`Blocked URL: ${url.hostname} resolves to a non-public address`);
	return url;
}
