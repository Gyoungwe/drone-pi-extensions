import dns, { type LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { type Cidr, isAllowedIp, normalizeHostname } from "./url-guard-ip.js";

export {
	assertPublicUrl,
	assertSafeHttpsUrl,
	type BoundedResponse,
	type FollowRedirectsOptions,
	fetchSafeHttpsBuffer,
	fetchSafeHttpsText,
	followRedirects,
	type HttpsDownloadFetcher,
	parseHttpsUrl,
	stripSensitiveRedirectHeaders,
} from "./https-download.js";
export {
	type Cidr,
	type EndpointHostScope,
	endpointHostScope,
	FAKE_IP_CIDR,
	ipInCidr,
	isAllowedIp,
	isPrivateOrReservedIp,
	isPublicIp,
	normalizeHostname,
	parseCidr,
} from "./url-guard-ip.js";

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
export type PinnedHttpsStreamOutcome =
	| { readonly kind: "redirect"; readonly status: number; readonly location?: string }
	| { readonly kind: "ok"; readonly response: Response };
export interface PinnedHttpsRequestOptions {
	readonly headers?: Record<string, string>;
	readonly maxBytes?: number;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly requestImpl?: typeof httpsRequest;
}

export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

type LookupCallback = (error: Error | null, address: string | LookupAddress[], family?: number) => void;

export function guardedLookup(allowRanges: readonly Cidr[] = []) {
	return (
		hostname: string,
		options: dns.LookupOptions | number | LookupCallback,
		callback?: LookupCallback,
	) => {
		const cb = typeof options === "function" ? options : (callback as LookupCallback);
		const opts: dns.LookupOptions =
			typeof options === "number"
				? { family: options }
				: typeof options === "object" && options
					? options
					: {};
		dns.lookup(hostname, { ...opts, all: true }, (error, addresses) => {
			if (error) return cb(error, []);
			const blocked = addresses.find((entry) => !isAllowedIp(entry.address, allowRanges));
			if (blocked || addresses.length === 0)
				return cb(
					new Error(`Blocked URL: ${hostname} resolves to a non-public address ${blocked?.address ?? ""}`),
					[],
				);
			const [first] = addresses;
			if (opts.all || !first) cb(null, addresses);
			else cb(null, first.address, first.family);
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
		if ((fam !== 4 && fam !== 6) || !isAllowedIp(addr, allowRanges))
			throw new Error(`Refused hostname ${host} resolving to private/reserved IP ${record.address}`);
		if (!pinned) pinned = { address: addr, family: fam };
	}
	if (!pinned) throw new Error(`DNS resolution returned no valid addresses for ${host}`);
	return pinned;
}

export function buildPinnedLookup(pinned: PinnedAddress): NonNullable<RequestOptions["lookup"]> {
	return ((
		_host: string,
		opts: { all?: boolean } | number | LookupCallback | undefined,
		cb?: LookupCallback,
	) => {
		const done = typeof opts === "function" ? opts : (cb as LookupCallback);
		if (opts && typeof opts === "object" && opts.all)
			done(null, [{ address: pinned.address, family: pinned.family }]);
		else done(null, pinned.address, pinned.family);
	}) as NonNullable<RequestOptions["lookup"]>;
}

const sanitizeHeaders = (headers: Record<string, string>, host: string): Record<string, string> => ({
	...Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== "host")),
	host,
});

function incomingHeadersToWeb(raw: IncomingMessage["headers"]): Headers {
	const out = new Headers();
	for (const [k, v] of Object.entries(raw)) {
		if (v === undefined) continue;
		for (const item of Array.isArray(v) ? v : [v]) out.append(k, item);
	}
	return out;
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
	res.on("close", () => {
		if (!res.complete) onReject(new Error("HTTPS response stream closed prematurely"));
	});
	res.on("error", (err) => onReject(err instanceof Error ? err : new Error(String(err))));
}

function openPinnedHttps<T>(
	url: URL,
	pinned: PinnedAddress,
	options: Omit<PinnedHttpsRequestOptions, "maxBytes">,
	onResponse: (
		res: IncomingMessage,
		done: (value?: T, error?: Error, keepAbort?: boolean) => void,
		detachAbort: () => void,
	) => void,
): Promise<T> {
	const { headers = {}, timeoutMs, signal, requestImpl = httpsRequest } = options;
	return new Promise((resolveOutcome, rejectOutcome) => {
		if (url.protocol !== "https:") {
			rejectOutcome(new Error(`Only https:// URLs are allowed (got ${url.protocol})`));
			return;
		}
		let settled = false;
		let activeRes: IncomingMessage | undefined;
		const host = normalizeHostname(url.hostname);
		const onAbort = () => {
			const abortErr = signal?.reason instanceof Error ? signal.reason : new Error("HTTPS request aborted");
			req.destroy(abortErr);
			activeRes?.destroy(abortErr);
			done(undefined, abortErr);
		};
		const detachAbort = () => signal?.removeEventListener("abort", onAbort);
		const done = (value?: T, error?: Error, keepAbort = false) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (!keepAbort) detachAbort();
			if (error) rejectOutcome(error);
			else if (value !== undefined) resolveOutcome(value);
		};
		const req = requestImpl(
			{
				hostname: host,
				port: url.port ? Number(url.port) : 443,
				path: `${url.pathname}${url.search}`,
				method: "GET",
				agent: false,
				headers: sanitizeHeaders(headers, url.host),
				servername: isIP(host) === 0 ? host : undefined,
				lookup: buildPinnedLookup(pinned),
				...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
			},
			(res) => {
				activeRes = res;
				onResponse(res, done, detachAbort);
			},
		);
		const timer = timeoutMs
			? setTimeout(() => {
					const timeoutErr = new Error(`HTTPS request timed out after ${timeoutMs}ms`);
					req.destroy(timeoutErr);
					activeRes?.destroy(timeoutErr);
					done(undefined, timeoutErr);
				}, timeoutMs)
			: undefined;
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		req.on("error", (err) => done(undefined, err instanceof Error ? err : new Error(String(err))));
		req.end();
	});
}

export function requestPinnedHttps(
	url: URL,
	pinned: PinnedAddress,
	options: PinnedHttpsRequestOptions = {},
): Promise<PinnedHttpsOutcome> {
	return openPinnedHttps<PinnedHttpsOutcome>(
		url,
		pinned,
		{ ...options, timeoutMs: options.timeoutMs ?? 10_000 },
		(res, done) => {
			const status = res.statusCode ?? 0;
			if (REDIRECT_STATUSES.has(status)) {
				const rawLoc = res.headers.location;
				res.destroy();
				done({ kind: "redirect", status, location: Array.isArray(rawLoc) ? rawLoc[0] : rawLoc });
				return;
			}
			readIncomingBuffer(
				res,
				options.maxBytes,
				(body) => done({ kind: "ok", status, headers: res.headers, body }),
				(e) => done(undefined, e),
			);
		},
	);
}

export function requestPinnedHttpsStream(
	url: URL,
	pinned: PinnedAddress,
	options: Omit<PinnedHttpsRequestOptions, "maxBytes"> = {},
): Promise<PinnedHttpsStreamOutcome> {
	return openPinnedHttps<PinnedHttpsStreamOutcome>(url, pinned, options, (res, done, detachAbort) => {
		const status = res.statusCode ?? 0;
		if (REDIRECT_STATUSES.has(status)) {
			const rawLoc = res.headers.location;
			res.destroy();
			done({ kind: "redirect", status, location: Array.isArray(rawLoc) ? rawLoc[0] : rawLoc });
			return;
		}
		const empty = NULL_BODY_STATUSES.has(status);
		if (empty) res.resume();
		res.once("close", detachAbort);
		const body = empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
		done(
			{ kind: "ok", response: new Response(body, { status, headers: incomingHeadersToWeb(res.headers) }) },
			undefined,
			true,
		);
	});
}
