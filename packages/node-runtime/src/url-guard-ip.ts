import { BlockList, isIP } from "node:net";

export interface Cidr {
	readonly base: bigint;
	readonly bits: number;
}
export type EndpointHostScope = "loopback" | "lan" | "remote";

const NON_PUBLIC_V4 = new BlockList();
for (const [net, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const)
	NON_PUBLIC_V4.addSubnet(net, prefix, "ipv4");

const LOOPBACK_LIST = new BlockList();
LOOPBACK_LIST.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK_LIST.addAddress("::1", "ipv6");

const LAN_V4_LIST = new BlockList();
for (const [net, prefix] of [
	["10.0.0.0", 8],
	["172.16.0.0", 12],
	["192.168.0.0", 16],
] as const)
	LAN_V4_LIST.addSubnet(net, prefix, "ipv4");

/** 198.18.0.0/15 (RFC 2544 benchmarking / fake-ip DNS proxies such as clash & sing-box). */
export const FAKE_IP_CIDR: Cidr = { base: 0xc6120000n, bits: 15 };

export function normalizeHostname(rawHost: string): string {
	const lower = rawHost.toLowerCase().replace(/\.+$/u, "");
	return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

const v4ToInt = (ip: string): bigint =>
	ip.split(".").reduce((acc, part) => (acc << 8n) | BigInt(Number(part)), 0n);

function expandV6(ip6: string): string[] | undefined {
	let s = ip6.toLowerCase().split("%")[0] ?? "";
	if (s.includes(".")) {
		const idx = s.lastIndexOf(":");
		const v4 = s.slice(idx + 1);
		if (isIP(v4) !== 4) return undefined;
		const p = v4.split(".").map(Number);
		const hi = (((p[0] ?? 0) << 8) | (p[1] ?? 0)).toString(16);
		const lo = (((p[2] ?? 0) << 8) | (p[3] ?? 0)).toString(16);
		s = `${s.slice(0, idx)}:${hi}:${lo}`;
	}
	const halves = s.split("::");
	if (halves.length > 2) return undefined;
	const left = halves[0] ? halves[0].split(":") : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = 8 - left.length - right.length;
	if (missing < 0 || (halves.length === 1 && missing !== 0)) return undefined;
	const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
	if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/u.test(g))) return undefined;
	return groups.map((g) => g.padStart(4, "0"));
}

const v4FromGroups = (hi: string, lo: string): string => {
	const hex = `${hi}${lo}`;
	return [0, 2, 4, 6].map((o) => Number.parseInt(hex.slice(o, o + 2), 16)).join(".");
};

const invertGroup = (g: string): string => (0xffff ^ Number.parseInt(g, 16)).toString(16).padStart(4, "0");
const isPublicV4 = (ip: string): boolean => isIP(ip) === 4 && !NON_PUBLIC_V4.check(ip, "ipv4");

function isPublicV6(ip: string): boolean {
	const groups = expandV6(ip);
	if (!groups) return false;
	const [g0 = "0", g1 = "0", g2 = "0", g3 = "0", , , g6 = "0", g7 = "0"] = groups;
	const first = Number.parseInt(g0, 16);
	if (first >= 0xff00 || (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00) return false;
	if ((first & 0xffc0) === 0xfec0) return false;
	if (g0 === "2002") return isPublicV4(v4FromGroups(g1, g2));
	if (g0 === "2001" && g1 === "0000")
		return isPublicV4(v4FromGroups(g2, g3)) && isPublicV4(v4FromGroups(invertGroup(g6), invertGroup(g7)));
	if (g0 === "2001") {
		const g1Num = Number.parseInt(g1, 16);
		if (g1 === "0db8" || (g1 === "0002" && g2 === "0000")) return false;
		if ((g1Num & 0xfff0) === 0x0010 || (g1Num & 0xfff0) === 0x0020) return false;
	}
	const isZeroPrefix = groups.slice(0, 5).every((g) => g === "0000");
	const isWellKnownNat64 = g0 === "0064" && g1 === "ff9b" && groups.slice(2, 6).every((g) => g === "0000");
	const embedsV4 = (isZeroPrefix && (groups[5] === "0000" || groups[5] === "ffff")) || isWellKnownNat64;
	return embedsV4 ? isPublicV4(v4FromGroups(g6, g7)) : first >= 0x2000 && first <= 0x3fff;
}

export function isPublicIp(rawIp: string): boolean {
	const ip = normalizeHostname(rawIp).split("%")[0] ?? "";
	const family = isIP(ip);
	return family === 4 ? isPublicV4(ip) : family === 6 ? isPublicV6(ip) : false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
	const ip = normalizeHostname(rawIp).split("%")[0] ?? "";
	return isIP(ip) !== 0 && !isPublicIp(ip);
}

export function parseCidr(cidr: string): Cidr {
	const [base, bitsPart] = cidr.split("/");
	const bits = Number(bitsPart);
	if (!bitsPart || !Number.isInteger(bits) || bits < 0 || bits > 32 || isIP(base ?? "") !== 4)
		throw new Error(`Invalid IPv4 CIDR: ${cidr}`);
	return { base: v4ToInt(base ?? ""), bits };
}

export function ipInCidr(rawIp: string, cidr: Cidr): boolean {
	const ip = normalizeHostname(rawIp).split("%")[0] ?? "";
	let v4: string | undefined;
	if (isIP(ip) === 4) v4 = ip;
	else if (isIP(ip) === 6) {
		const groups = expandV6(ip);
		const embedsV4 =
			groups?.slice(0, 4).every((g) => g === "0000") &&
			((groups[4] === "0000" && groups[5] === "ffff") || (groups[4] === "ffff" && groups[5] === "0000"));
		if (embedsV4 && groups) v4 = v4FromGroups(groups[6] ?? "0", groups[7] ?? "0");
	}
	if (!v4 || isIP(v4) !== 4) return false;
	const mask = cidr.bits === 0 ? 0n : (~0n << BigInt(32 - cidr.bits)) & 0xffffffffn;
	return (v4ToInt(v4) & mask) === (cidr.base & mask);
}

export function isAllowedIp(ip: string, allowRanges: readonly Cidr[] = []): boolean {
	return isPublicIp(ip) || allowRanges.some((cidr) => ipInCidr(ip, cidr));
}

export function endpointHostScope(endpoint: string): EndpointHostScope {
	const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/iu.exec(endpoint)?.[1];
	if (!authority || authority.includes("@")) return "remote";
	let hostname: string | null = null;
	if (authority.startsWith("[")) {
		const bracket = authority.indexOf("]");
		const port = bracket >= 0 ? authority.slice(bracket + 1) : "";
		if (bracket >= 0 && (!port || /^:\d+$/u.test(port))) hostname = authority.slice(0, bracket + 1);
	} else {
		const colon = authority.lastIndexOf(":");
		hostname =
			colon < 0
				? authority
				: !authority.slice(0, colon).includes(":") && /^:\d+$/u.test(authority.slice(colon))
					? authority.slice(0, colon)
					: null;
	}
	if (!hostname) return "remote";
	if (hostname.toLowerCase() === "localhost") return "loopback";
	const address = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
	const family = isIP(address);
	if (family === 0) return "remote";
	if (LOOPBACK_LIST.check(address, family === 4 ? "ipv4" : "ipv6")) return "loopback";
	return family === 4 && LAN_V4_LIST.check(address, "ipv4") ? "lan" : "remote";
}
