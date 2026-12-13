import { readLimitedText } from "@gyoungwe/node-runtime/response-text";
import { zoteroLibraryPath } from "./zotero-library.js";

/**
 * Read-only view of the two Zotero channels: the desktop connector and the Web API. The write
 * runtime builds on these helpers, but the read-only entry must not bundle it: it carries the
 * local-PDF upload, whose file handle can write. This module only reads (GETs and the connector's
 * read-only POSTs) and never touches the disk (docs/PI-EXTENSION-CONVENTIONS.md §5).
 */

export const ZOTERO_ENDPOINTS = Object.freeze({
	connector: "http://127.0.0.1:23119",
	localApi: "http://127.0.0.1:23119/api",
	webApi: "https://api.zotero.org",
});

export function timeoutSignal(ms: number, signal?: AbortSignal) {
	const timer = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timer]) : timer;
}

export async function readJson(response: Response, limit = 2 * 1024 * 1024): Promise<any> {
	const body = await readLimitedText(response, limit, "Zotero response too large; outcome remains unknown.");
	if (!body.trim()) return null;
	try {
		return JSON.parse(body);
	} catch {
		return { text: body.slice(0, 2000) };
	}
}

/** The connector's ping is a POST, but it only reads the running desktop's state. */
export async function connectorPost(
	fetchImpl: typeof fetch,
	path: string,
	body: unknown,
	{ timeoutMs = 20000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
	const response = await fetchImpl(`${ZOTERO_ENDPOINTS.connector}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json" },
		body: JSON.stringify(body),
		signal: timeoutSignal(timeoutMs, signal),
		redirect: "error",
	});
	return {
		status: response.status,
		ok: response.ok,
		headers: response.headers,
		json: await readJson(response),
	};
}

/** Whether the Zotero desktop connector answers, and which version. */
export async function probeZoteroConnector({
	fetchImpl = fetch,
	signal,
	timeoutMs = 3000,
}: {
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
} = {}) {
	try {
		const response = await connectorPost(fetchImpl, "/connector/ping", {}, { timeoutMs, signal });
		return {
			reachable: response.ok,
			status: response.status,
			version: response.headers?.get?.("X-Zotero-Version") || null,
		};
	} catch (error) {
		const timedOut = error instanceof Error && error.name === "TimeoutError";
		return { reachable: false, error: timedOut ? "timeout" : "unreachable" };
	}
}

export function zoteroWebApiConfig(env: Record<string, string | undefined> = process.env) {
	// Accept both `user`/`group` (pyzotero / zotero-mcp, what Drone injects) and `users`/`groups`.
	const path = zoteroLibraryPath(env.ZOTERO_LIBRARY_TYPE);
	const libraryType: string = path ?? String(env.ZOTERO_LIBRARY_TYPE);
	const libraryId = env.ZOTERO_LIBRARY_ID || env.ZOTERO_USER_ID || "";
	const apiKey = env.ZOTERO_API_KEY || "";
	const configured = path !== null && /^\d+$/.test(libraryId) && apiKey.length > 0;
	return { libraryType, libraryId, apiKey, configured };
}

/**
 * Zotero 10+ local write channel: same v3 routes as the Web API on the desktop's local API
 * (personal library = users/0), authenticated by a local key that Zotero grants through its own
 * dialog plus the Zotero-Server-ID of the database the key belongs to.
 */
export function zoteroLocalWriteConfig(env: Record<string, string | undefined> = process.env) {
	const apiKey = env.ZOTERO_LOCAL_API_KEY || "";
	const serverId = env.ZOTERO_LOCAL_SERVER_ID || "";
	return {
		libraryType: "users",
		libraryId: "0",
		apiKey,
		serverId,
		base: ZOTERO_ENDPOINTS.localApi,
		local: true,
		configured: apiKey.length > 0 && /^[A-Za-z0-9]{1,64}$/.test(serverId),
	};
}

/** The Zotero-Server-ID the running desktop reports (null when unreachable or older than Zotero 10). */
export async function localServerId({
	fetchImpl = fetch,
	signal,
}: {
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
} = {}) {
	try {
		const response = await fetchImpl(`${ZOTERO_ENDPOINTS.localApi}/`, {
			headers: { "Zotero-API-Version": "3" },
			signal: timeoutSignal(3000, signal),
			redirect: "error",
		});
		return response.headers.get("zotero-server-id") || null;
	} catch {
		return null;
	}
}

export function authHeaders(config: Record<string, any>): Record<string, string> {
	return config.local
		? { "Zotero-API-Key": config.apiKey, "Zotero-Server-ID": config.serverId }
		: { "Zotero-API-Key": config.apiKey };
}

/** A GET against the Web API; the read-only entry never asks for a write token. */
export async function webGet(
	fetchImpl: typeof fetch,
	config: Record<string, any>,
	path: string,
	{ signal, timeoutMs = 20000 }: { signal?: AbortSignal; timeoutMs?: number } = {},
) {
	const response = await fetchImpl(`${config.base || ZOTERO_ENDPOINTS.webApi}${path}`, {
		method: "GET",
		headers: { "Zotero-API-Version": "3", ...authHeaders(config), Accept: "application/json" },
		signal: timeoutSignal(timeoutMs, signal),
		redirect: "error",
	});
	return {
		status: response.status,
		ok: response.ok,
		json: await readJson(response),
		total: Number(response.headers.get("Total-Results")),
	};
}

/** Which library the key reaches and whether it may write there; never the key itself. */
export async function webKeyAccess({
	fetchImpl = fetch,
	config,
	signal,
}: {
	fetchImpl?: typeof fetch;
	config: Record<string, any>;
	signal?: AbortSignal;
}): Promise<{
	userID: number | null;
	username: string | null;
	library: boolean;
	write: boolean;
}> {
	const response = await webGet(fetchImpl, config, "/keys/current", { signal });
	if (!response.ok)
		throw new Error(`Zotero Web API rejected the key (HTTP ${response.status}); no write performed.`);
	const access = response.json?.access || {};
	const scope =
		config.libraryType === "groups"
			? access.groups?.[config.libraryId] || access.groups?.all || {}
			: String(response.json?.userID ?? "") === config.libraryId
				? access.user || {}
				: {};
	return {
		userID: response.json?.userID ?? null,
		username: typeof response.json?.username === "string" ? response.json.username.slice(0, 100) : null,
		library: scope.library === true,
		write: scope.write === true,
	};
}
