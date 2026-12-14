import { request as httpsRequest } from "node:https";
import {
	assertSafeHttpsUrl,
	type DnsLookupFn,
	isPrivateOrReservedIp,
	fetchSafeHttpsBuffer as runtimeFetchSafeHttpsBuffer,
	fetchSafeHttpsText as runtimeFetchSafeHttpsText,
} from "@gyoungwe/node-runtime/url-guard";

export { assertSafeHttpsUrl, type DnsLookupFn, isPrivateOrReservedIp };

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_USER_AGENT = "pi-studio-importer/1.0";

export function fetchSafeHttpsBuffer(
	rawUrl: string,
	maxBytes: number,
	fetchImpl: typeof fetch,
	lookupImpl?: DnsLookupFn,
	requestImpl: typeof httpsRequest = httpsRequest,
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ buffer: Buffer; finalUrl: string }> {
	return runtimeFetchSafeHttpsBuffer(
		rawUrl,
		maxBytes,
		fetchImpl,
		lookupImpl,
		requestImpl,
		timeoutMs,
		DEFAULT_USER_AGENT,
	);
}

export function fetchSafeHttpsText(
	rawUrl: string,
	maxBytes: number,
	fetchImpl: typeof fetch,
	lookupImpl?: DnsLookupFn,
	requestImpl: typeof httpsRequest = httpsRequest,
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ text: string; finalUrl: string }> {
	return runtimeFetchSafeHttpsText(
		rawUrl,
		maxBytes,
		fetchImpl,
		lookupImpl,
		requestImpl,
		timeoutMs,
		DEFAULT_USER_AGENT,
	);
}
