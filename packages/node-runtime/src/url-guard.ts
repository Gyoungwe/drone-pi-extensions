import dns, { type LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { BlockList, isIP } from "node:net";

export interface Cidr {
	readonly base: bigint;
	readonly bits: number;
}

export type EndpointHostScope = "loopback" | "lan" | "remote";
export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

export interface PinnedAddress {
	readonly address: string;
	readonly family: 4 | 6;
}

export type PinnedHttpsOutcome =
	| { readonly kind: "redirect"; readonly status: number; readonly location?: string }
	| {
			readonly kind: "ok";
			readonly status: number;
			readonly headers: IncomingMessage["headers"];
			readonly body: Buffer;
	  };

export interface PinnedHttpsRequestOptions {
	readonly headers?: Record<string, string>;
	readonly maxBytes?: number;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly requestImpl?: typeof httpsRequest;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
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

function v4ToInt(ip: string): bigint {
	return ip.split(".").reduce((acc, part) => (acc << 8n) | BigInt(Number(part)), 0n);
}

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

function isPublicV4(ip: string): boolean {
	return isIP(ip) === 4 && !NON_PUBLIC_V4.check(ip, "ipv4");
}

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
	const embedsV4 =
		(groups.slice(0, 5).every((g) => g === "0000") && (groups[5] === "0000" || groups[5] === "ffff")) ||
		(g0 === "0064" && g1 === "ff9b");
	return embedsV4 ? isPublicV4(v4FromGroups(g6, g7)) : first >= 0x2000 && first <= 0x3fff;
}

export function isPublicIp(rawIp: string): boolean {
	const ip = normalizeHostname(rawIp).split("%")[0] ?? "";
	const family = isIP(ip);
	if (family === 4) return isPublicV4(ip);
	if (family === 6) return isPublicV6(ip);
	return false;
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
	else if (isIP(ip) === 6 && ip.toLowerCase().startsWith("::ffff:")) {
		const groups = expandV6(ip);
		if (groups) v4 = v4FromGroups(groups[6] ?? "0", groups[7] ?? "0");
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
	if (family === 4 && LAN_V4_LIST.check(address, "ipv4")) return "lan";
	return "remote";
}

type LookupCallback = (error: Error | null, address: string | LookupAddress[], family?: number) => void;

export function guardedLookup(allowRanges: readonly Cidr[] = []) {
	return (hostname: string, options: dns.LookupOptions, callback: LookupCallback) => {
		dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
			if (error) return callback(error, []);
			const blocked = addresses.find((entry) => !isAllowedIp(entry.address, allowRanges));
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

export async function resolvePinnedAddress(
	rawHost: string,
	lookupImpl: DnsLookupFn = (h) => dns.promises.lookup(h, { all: true, verbatim: true }),
	allowRanges: readonly Cidr[] = [],
): Promise<PinnedAddress> {
	const host = normalizeHostname(rawHost);
	const directFamily = isIP(host);
	if (directFamily === 4 || directFamily === 6) {
		if (!isAllowedIp(host, allowRanges))
			throw new Error(`Refused private, loopback, or metadata IP address: ${host}`);
		return { address: host, family: directFamily };
	}
	const records = await lookupImpl(host);
	if (records.length === 0) throw new Error(`DNS resolution returned no addresses for ${host}`);
	let pinned: PinnedAddress | undefined;
	for (const record of records) {
		const addr = normalizeHostname(record.address).split("%")[0] ?? "";
		const fam = isIP(addr);
		if ((fam !== 4 && fam !== 6) || !isAllowedIp(addr, allowRanges)) {
			throw new Error(`Refused hostname ${host} resolving to private/reserved IP ${record.address}`);
		}
		if (!pinned) pinned = { address: addr, family: fam };
	}
	if (!pinned) throw new Error(`DNS resolution returned no valid addresses for ${host}`);
	return pinned;
}

export function buildPinnedLookup(pinned: PinnedAddress): NonNullable<RequestOptions["lookup"]> {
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

function readIncomingBuffer(
	res: IncomingMessage,
	maxBytes: number | undefined,
	onResolve: (body: Buffer) => void,
	onReject: (error: Error) => void,
): void {
	const declared = Number(res.headers["content-length"] ?? "0");
	if (maxBytes !== undefined && Number.isFinite(declared) && declared > maxBytes) {
		res.destroy();
		onReject(new Error(`Remote file exceeds ${maxBytes} byte limit (${declared} bytes)`));
		return;
	}
	const chunks: Buffer[] = [];
	let total = 0;
	res.on("data", (chunk: Buffer | string) => {
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		total += buf.byteLength;
		if (maxBytes !== undefined && total > maxBytes) {
			res.destroy();
			onReject(new Error(`Remote file exceeds ${maxBytes} byte limit`));
			return;
		}
		chunks.push(buf);
	});
	res.on("end", () => onResolve(Buffer.concat(chunks, total)));
	res.on("error", (err) => onReject(err instanceof Error ? err : new Error(String(err))));
}

export function requestPinnedHttps(
	url: URL,
	pinned: PinnedAddress,
	options: PinnedHttpsRequestOptions = {},
): Promise<PinnedHttpsOutcome> {
	const { headers = {}, maxBytes, timeoutMs = 10_000, signal, requestImpl = httpsRequest } = options;
	return new Promise((resolveOutcome, rejectOutcome) => {
		let settled = false;
		let activeRes: IncomingMessage | undefined;
		const settle = (outcome?: PinnedHttpsOutcome, error?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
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
				headers: { ...headers, host: url.host },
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
					settle({ kind: "redirect", status, location: Array.isArray(rawLoc) ? rawLoc[0] : rawLoc });
					return;
				}
				readIncomingBuffer(
					res,
					maxBytes,
					(body) => settle({ kind: "ok", status, headers: res.headers, body }),
					(e) => settle(undefined, e),
				);
			},
		);
		const onAbort = () => {
			const abortErr = signal?.reason instanceof Error ? signal.reason : new Error("HTTPS request aborted");
			req.destroy(abortErr);
			activeRes?.destroy(abortErr);
			settle(undefined, abortErr);
		};
		if (signal?.aborted) return onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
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
