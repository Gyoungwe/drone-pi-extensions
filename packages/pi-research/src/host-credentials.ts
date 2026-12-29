import { CREDENTIAL_BRAND, CREDENTIAL_TOPIC, type HarnessAnswer } from "./zotero-credentials.js";

/**
 * Optional host-managed API keys for public literature services (`pi-research:credential`).
 * Follows the same branded single-reply bus contract as Zotero credentials, with graceful
 * keyless fallback when no harness listens or no key is granted for the current workspace.
 */

export type HostApiCredentialService = "openalex" | "ncbi" | "semantic-scholar";

export type CredentialEvents = {
	emit(channel: string, data: unknown): void;
};

export interface ApiKeyCredentialRequest {
	v: 1;
	service: HostApiCredentialService;
	reply(result: unknown): void;
}

export interface ApiKeyCredentialReply {
	v: 1;
	readonly [CREDENTIAL_BRAND]: true;
	apiKey?: string;
}

const SENSITIVE_QUERY_PARAMS = new Set(["api_key", "apikey", "key", "token", "access_token"]);
const SENSITIVE_QUERY_RE = /([?&](?:api_key|apikey|key|token|access_token)=)[^&#\s"')>]+/giu;

function isBrandedReply(value: unknown): value is ApiKeyCredentialReply {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as Record<symbol, unknown>)[CREDENTIAL_BRAND] === true
	);
}

/**
 * Requests a single API key from the host harness over `pi-research:credential`.
 * Accepts at most one branded v1 reply; null/undefined or absent listeners fall back to keyless mode.
 */
export async function requestHostApiKey(
	events: CredentialEvents | undefined,
	service: HostApiCredentialService,
): Promise<{ answer: HarnessAnswer; apiKey?: string }> {
	if (!events) return { answer: "none" };
	const replies: unknown[] = [];
	const request: ApiKeyCredentialRequest = Object.freeze({
		v: 1,
		service,
		reply: (result: unknown) => {
			replies.push(result);
		},
	});
	events.emit(CREDENTIAL_TOPIC, request);
	if (!replies.length) return { answer: "none" };
	const reply = await replies[0];
	if (replies.length > 1) return { answer: "refused" };
	if (reply === null || reply === undefined) return { answer: "none" };
	if (!isBrandedReply(reply)) return { answer: "refused" };
	if (reply.v !== 1) return { answer: "accepted" };
	const apiKey = typeof reply.apiKey === "string" && reply.apiKey.trim() ? reply.apiKey.trim() : undefined;
	return apiKey ? { answer: "accepted", apiKey } : { answer: "accepted" };
}

/** Removes sensitive credential query parameters (such as `api_key`) from a URL string. */
export function stripSensitiveQueryParams(rawUrl: string | URL): string {
	try {
		const parsed = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(rawUrl);
		for (const key of [...parsed.searchParams.keys()]) {
			if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) parsed.searchParams.delete(key);
		}
		return parsed.href;
	} catch {
		return String(rawUrl).replace(SENSITIVE_QUERY_RE, "$1[REDACTED]");
	}
}

/** Strips sensitive query params and any known secret values (raw or URL-encoded) from text. */
export function redactSecretsFromText(text: string, secrets: readonly (string | undefined)[] = []): string {
	let sanitized = text.replace(SENSITIVE_QUERY_RE, "$1[REDACTED]");
	for (const raw of secrets) {
		const secret = raw?.trim();
		if (!secret) continue;
		sanitized = sanitized.replaceAll(secret, "[REDACTED]");
		const encoded = encodeURIComponent(secret);
		if (encoded !== secret) sanitized = sanitized.replaceAll(encoded, "[REDACTED]");
	}
	return sanitized;
}
