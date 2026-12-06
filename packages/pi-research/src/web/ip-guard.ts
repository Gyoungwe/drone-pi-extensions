import dns, { type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import {
	isAllowedIp,
	normalizeHostname,
	FAKE_IP_CIDR as RUNTIME_FAKE_IP_CIDR,
	guardedLookup as runtimeGuardedLookup,
	ipInCidr as runtimeIpInCidr,
	isPublicIp as runtimeIsPublicIp,
	parseCidr as runtimeParseCidr,
} from "@gyoungwe/node-runtime/url-guard";

export interface Cidr {
	readonly base: bigint;
	readonly bits: number;
}
type LookupCallback = (error: Error | null, address: string | LookupAddress[], family?: number) => void;
export const FAKE_IP_CIDR: Cidr = RUNTIME_FAKE_IP_CIDR;
export const isPublicIp: (rawIp: string) => boolean = runtimeIsPublicIp;
export const parseCidr: (cidr: string) => Cidr = runtimeParseCidr;
export const ipInCidr: (rawIp: string, cidr: Cidr) => boolean = runtimeIpInCidr;
export function guardedLookup(allowRanges: readonly Cidr[] = []) {
	return runtimeGuardedLookup(allowRanges) as (
		hostname: string,
		options: dns.LookupOptions | number | LookupCallback,
		callback?: LookupCallback,
	) => void;
}

/**
 * Accepts only public http(s) URLs: the host and every address it resolves to must be public or
 * inside `allowRanges`. The connection resolves again through `guardedLookup`.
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
