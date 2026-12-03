import { BlockList, isIP } from "node:net";

export type EndpointHostScope = "loopback" | "lan" | "remote";

const LOOPBACK_ADDRESSES = new BlockList();
LOOPBACK_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK_ADDRESSES.addAddress("::1", "ipv6");

const PRIVATE_IPV4_ADDRESSES = new BlockList();
PRIVATE_IPV4_ADDRESSES.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_IPV4_ADDRESSES.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_IPV4_ADDRESSES.addSubnet("192.168.0.0", 16, "ipv4");

function rawHostname(endpoint: string): string | null {
	const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/iu.exec(endpoint)?.[1];
	if (!authority || authority.includes("@")) return null;
	if (authority.startsWith("[")) {
		const bracket = authority.indexOf("]");
		if (bracket < 0) return null;
		const port = authority.slice(bracket + 1);
		if (port && !/^:\d+$/u.test(port)) return null;
		return authority.slice(0, bracket + 1);
	}
	const colon = authority.lastIndexOf(":");
	if (colon < 0) return authority;
	if (authority.slice(0, colon).includes(":") || !/^:\d+$/u.test(authority.slice(colon))) return null;
	return authority.slice(0, colon);
}

/** Classify literal hosts before URL parsing normalizes numeric IP aliases. */
export function endpointHostScope(endpoint: string): EndpointHostScope {
	const hostname = rawHostname(endpoint);
	if (!hostname) return "remote";
	if (hostname.toLowerCase() === "localhost") return "loopback";
	const address = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
	const family = isIP(address);
	if (family === 0) return "remote";
	const type = family === 4 ? "ipv4" : "ipv6";
	if (LOOPBACK_ADDRESSES.check(address, type)) return "loopback";
	if (family === 4 && PRIVATE_IPV4_ADDRESSES.check(address, "ipv4")) return "lan";
	return "remote";
}
