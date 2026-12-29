import { CREDENTIAL_BRAND, CREDENTIAL_TOPIC, type HarnessAnswer } from "./zotero-credentials.js";

export {
	assertSafeCrossOriginUrl,
	extractRequestSecrets,
	fetchWithSafeRedirects,
	redactPayloadSecrets,
	redactSecretsFromText,
	safeCancelBody,
	sanitizeError,
	stripSensitiveHeaders,
	stripSensitiveQueryParams,
} from "./credential-redaction.js";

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
	service: HostApiCredentialService;
	apiKey?: string;
}

function isBrandedReply(value: unknown): value is ApiKeyCredentialReply {
	try {
		return (
			typeof value === "object" &&
			value !== null &&
			(value as Record<symbol, unknown>)[CREDENTIAL_BRAND] === true
		);
	} catch {
		return false;
	}
}

function suppressRejection(value: unknown): void {
	try {
		if (value instanceof Promise) {
			// Invoke native Promise.prototype.then directly so a shadowed throwing own `.then` getter cannot prevent handling.
			Promise.prototype.then.call(value, undefined, () => undefined);
			return;
		}
		if (value && typeof (value as PromiseLike<unknown>).then === "function") {
			Promise.resolve(value).catch(() => undefined);
		}
	} catch {
		// Ignore adversarial throwing `.then` getters when discarding replies.
	}
}

/** Rejects control characters (preventing CRLF header injection) before trimming spaces. */
export function sanitizeApiKey(value: unknown): string | undefined {
	if (typeof value !== "string" || /\p{Cc}/u.test(value)) return undefined;
	const trimmed = value.trim();
	return trimmed || undefined;
}

/** Returns a sanitized explicit key, or falls back to a host-managed key over `pi-research:credential`. */
export async function resolveHostApiKey(
	explicit: unknown,
	events: CredentialEvents | undefined,
	service: HostApiCredentialService,
): Promise<string | undefined> {
	return sanitizeApiKey(explicit) ?? (await requestHostApiKey(events, service)).apiKey;
}

/**
 * Requests a single API key from the host harness over `pi-research:credential`.
 * Accepts at most one synchronous branded v1 reply matching `service`; absent, failing, or
 * malformed listeners fall back to keyless mode without propagating internal listener errors.
 */
export async function requestHostApiKey(
	events: CredentialEvents | undefined,
	service: HostApiCredentialService,
): Promise<{ answer: HarnessAnswer; apiKey?: string }> {
	if (!events) return { answer: "none" };
	const replies: unknown[] = [];
	let closed = false;
	const request: ApiKeyCredentialRequest = Object.freeze({
		v: 1,
		service,
		reply: (result: unknown) => {
			if (closed) {
				suppressRejection(result);
				return;
			}
			replies.push(result);
		},
	});
	try {
		events.emit(CREDENTIAL_TOPIC, request);
	} catch {
		for (const item of replies) suppressRejection(item);
		return { answer: "none" };
	} finally {
		closed = true;
	}
	if (!replies.length) return { answer: "none" };
	if (replies.length > 1) {
		for (const item of replies) suppressRejection(item);
		return { answer: "refused" };
	}
	let reply: unknown;
	try {
		reply = await replies[0];
	} catch {
		return { answer: "none" };
	}
	if (reply === null || reply === undefined) return { answer: "none" };
	if (!isBrandedReply(reply)) return { answer: "refused" };
	let rawApiKey: unknown;
	try {
		if (reply.v !== 1) return { answer: "accepted" };
		if (reply.service !== service) return { answer: "refused" };
		rawApiKey = reply.apiKey;
	} catch {
		return { answer: "refused" };
	}
	const apiKey = sanitizeApiKey(rawApiKey);
	return apiKey ? { answer: "accepted", apiKey } : { answer: "accepted" };
}
