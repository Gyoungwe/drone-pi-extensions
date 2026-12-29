/**
 * Secret-safe URL, header, text, and Error redaction plus safe cross-origin redirect handling
 * for host-managed API keys used by `pi-research` literature tools.
 */

const SENSITIVE_QUERY_PARAMS = new Set(["api_key", "apikey", "key", "token", "access_token"]);
const SENSITIVE_KEY_NAME_RE = /api[-_]?key|token|secret/iu;
const SENSITIVE_HEADER_NAMES = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key"]);
const QUERY_PAIR_RE = /([?&])([^=&#?\s"')>]+)=([^&#\s"'>]*)/gu;
const SENSITIVE_HEADER_RE =
	/\b(x-api-key|authorization|proxy-authorization)(\s*[:=]\s*)([^\s,;'"`\]})>]+)/giu;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;

function decodeRepeatedly(raw: string, plusAsSpace: boolean): string {
	let current = raw;
	for (let i = 0; i < 2; i += 1) {
		try {
			const input = plusAsSpace ? current.replaceAll("+", " ") : current;
			const decoded = decodeURIComponent(input);
			if (decoded === current) break;
			current = decoded;
		} catch {
			break;
		}
	}
	return current;
}

function isSensitiveQueryKey(rawKey: string): boolean {
	for (const plusAsSpace of [false, true]) {
		const decoded = decodeRepeatedly(rawKey, plusAsSpace).trim().toLowerCase();
		if (SENSITIVE_QUERY_PARAMS.has(decoded) || SENSITIVE_KEY_NAME_RE.test(decoded)) return true;
	}
	return false;
}

const MAX_REGEX_SECRET_LENGTH = 512;
const UTF8_ENCODER = new TextEncoder();

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function buildSecretRegex(raw: string | undefined): RegExp | null {
	const secret = raw?.trim();
	if (!secret || secret.length > MAX_REGEX_SECRET_LENGTH) return null;
	const parts: string[] = [];
	for (const ch of secret) {
		const bytes = [...UTF8_ENCODER.encode(ch)];
		const pctOnce = bytes.map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
		const pctTwice = bytes.map((b) => `%25${b.toString(16).padStart(2, "0")}`).join("");
		const branches = [pctTwice, pctOnce, ...(ch === " " ? ["\\+"] : []), escapeRegex(ch)];
		parts.push(`(?:${branches.join("|")})`);
	}
	return new RegExp(parts.join(""), "giu");
}

interface SecretMatcher {
	regexes: RegExp[];
	fallbacks: string[];
}

function compileSecretMatcher(secrets: readonly (string | undefined)[]): SecretMatcher {
	const unique = [...new Set(secrets.map((s) => s?.trim()).filter((s): s is string => Boolean(s)))].sort(
		(a, b) => b.length - a.length,
	);
	const regexes: RegExp[] = [];
	const fallbacks: string[] = [];
	for (const secret of unique) {
		const re = buildSecretRegex(secret);
		if (re) regexes.push(re);
		else fallbacks.push(secret, encodeURIComponent(secret));
	}
	return { regexes, fallbacks };
}

function valueContainsSecret(rawValue: string, matcher: SecretMatcher): boolean {
	if ((!matcher.regexes.length && !matcher.fallbacks.length) || !rawValue) return false;
	const forms = [rawValue, decodeRepeatedly(rawValue, false), decodeRepeatedly(rawValue, true)];
	for (const re of matcher.regexes) {
		for (const form of forms) {
			re.lastIndex = 0;
			if (re.test(form)) return true;
		}
	}
	return matcher.fallbacks.some((literal) => forms.some((form) => form.includes(literal)));
}

function redactQueryParamsInText(text: string): string {
	return text.replace(QUERY_PAIR_RE, (full, sep: string, key: string, rawVal: string) => {
		if (!isSensitiveQueryKey(key)) return full;
		const trailing = !rawVal.includes("(") && rawVal.endsWith(")") ? ")" : "";
		return `${sep}${key}=[REDACTED]${trailing}`;
	});
}

/** Removes sensitive query parameters (by raw/decoded name or reflected secret value) from a URL. */
export function stripSensitiveQueryParams(
	rawUrl: string | URL,
	secrets: readonly (string | undefined)[] = [],
): string {
	const matcher = compileSecretMatcher(secrets);
	try {
		const parsed = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(rawUrl);
		if (!parsed.search) return parsed.href;
		const kept = parsed.search
			.slice(1)
			.split("&")
			.filter((segment) => {
				if (!segment) return false;
				const eq = segment.indexOf("=");
				const rawKey = eq >= 0 ? segment.slice(0, eq) : segment;
				const rawVal = eq >= 0 ? segment.slice(eq + 1) : "";
				if (isSensitiveQueryKey(rawKey)) return false;
				if (valueContainsSecret(rawKey, matcher) || valueContainsSecret(rawVal, matcher)) return false;
				return true;
			});
		parsed.search = kept.length ? `?${kept.join("&")}` : "";
		return parsed.href;
	} catch {
		return redactSecretsFromText(String(rawUrl), secrets);
	}
}

/** Validates a cross-origin redirect target: rejects secrets in path/hash and strips sensitive query params. */
export function assertSafeCrossOriginUrl(candidate: URL, secrets: readonly (string | undefined)[] = []): URL {
	const matcher = compileSecretMatcher(secrets);
	if (valueContainsSecret(candidate.pathname, matcher) || valueContainsSecret(candidate.hash, matcher)) {
		throw new Error(`Refused cross-origin redirect containing credential to ${candidate.origin}`);
	}
	return new URL(stripSensitiveQueryParams(candidate, secrets));
}

/** Safely cancels a response body stream, swallowing both synchronous and asynchronous throws. */
export async function safeCancelBody(response: Response): Promise<void> {
	try {
		await Promise.resolve(response.body?.cancel?.()).catch(() => undefined);
	} catch {
		// Ignore synchronous or asynchronous throws when discarding response bodies.
	}
}

/** Drops sensitive credential headers (such as `x-api-key` and `authorization`) before cross-origin hops. */
export function stripSensitiveHeaders(headers?: Record<string, string>): Record<string, string> {
	if (!headers) return {};
	return Object.fromEntries(
		Object.entries(headers).filter(([key]) => !SENSITIVE_HEADER_NAMES.has(key.toLowerCase())),
	);
}

/** Collects sensitive query param values and header values present on an outbound request. */
export function extractRequestSecrets(url: URL, headers?: Record<string, string>): string[] {
	const found = new Set<string>();
	for (const [key, value] of url.searchParams.entries()) {
		if (isSensitiveQueryKey(key) && value.trim()) found.add(value.trim());
	}
	if (headers) {
		for (const [key, value] of Object.entries(headers)) {
			if (SENSITIVE_HEADER_NAMES.has(key.toLowerCase()) && value.trim()) found.add(value.trim());
		}
	}
	return [...found];
}

/** Strips secrets under any raw/percent/form/WHATWG encoding plus sensitive params and headers. */
export function redactSecretsFromText(text: string, secrets: readonly (string | undefined)[] = []): string {
	let sanitized = text;
	const matcher = compileSecretMatcher(secrets);
	for (const re of matcher.regexes) {
		re.lastIndex = 0;
		sanitized = sanitized.replace(re, "[REDACTED]");
	}
	for (const literal of matcher.fallbacks) {
		sanitized = sanitized.replaceAll(literal, "[REDACTED]");
	}
	return redactQueryParamsInText(sanitized).replace(SENSITIVE_HEADER_RE, "$1$2[REDACTED]");
}

/** Redacts echoed secret values from returned structured payloads (no-op when no secrets are active). */
export function redactPayloadSecrets<T>(value: T, secrets: readonly (string | undefined)[]): T {
	if (!secrets.some((item) => item?.trim())) return value;
	return sanitizeErrorValue(value, secrets, new WeakMap<object, unknown>()) as T;
}

function sanitizeErrorValue(
	error: unknown,
	secrets: readonly (string | undefined)[],
	seen: WeakMap<object, unknown>,
): unknown {
	if (typeof error === "string") return redactSecretsFromText(error, secrets);
	if (error === null || typeof error !== "object") return error;
	if (error instanceof URL) {
		const redacted = redactSecretsFromText(stripSensitiveQueryParams(error, secrets), secrets);
		try {
			return new URL(redacted);
		} catch {
			return redacted;
		}
	}
	if (seen.has(error)) return seen.get(error);
	if (Array.isArray(error)) {
		const next: unknown[] = [];
		seen.set(error, next);
		for (const item of error) next.push(sanitizeErrorValue(item, secrets, seen));
		return next;
	}
	if (!(error instanceof Error)) {
		const out: Record<string, unknown> = {};
		seen.set(error, out);
		for (const [key, value] of Object.entries(error)) out[key] = sanitizeErrorValue(value, secrets, seen);
		return out;
	}
	const copy = new Error(redactSecretsFromText(error.message, secrets));
	copy.name = error.name;
	if (typeof error.stack === "string") copy.stack = redactSecretsFromText(error.stack, secrets);
	seen.set(error, copy);
	if ("cause" in error && error.cause !== undefined) {
		copy.cause = sanitizeErrorValue(error.cause, secrets, seen);
	}
	for (const [key, value] of Object.entries(error)) {
		(copy as unknown as Record<string, unknown>)[key] = sanitizeErrorValue(value, secrets, seen);
	}
	return copy;
}

/** Returns an error (including `cause`, `stack`, `URL` fields, and cyclic graphs) with all secrets redacted. */
export function sanitizeError(error: unknown, secrets: readonly (string | undefined)[] = []): unknown {
	return sanitizeErrorValue(error, secrets, new WeakMap<object, unknown>());
}

/**
 * Follows HTTP 301/302/303/307/308 redirects manually so `x-api-key` headers and sensitive query
 * parameters are stripped on cross-origin hops, HTTPS→HTTP downgrades are refused, and loops stop.
 */
export async function fetchWithSafeRedirects(
	fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
	rawUrl: string,
	opts: { signal?: AbortSignal; headers?: Record<string, string>; maxRedirects?: number } = {},
): Promise<Response> {
	const start = new URL(rawUrl);
	const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
	const baseHeaders = opts.headers ?? {};
	const secrets = extractRequestSecrets(start, baseHeaders);
	const visited = new Set<string>([start.href]);
	let current = start;
	let crossedOrigin = false;
	try {
		for (let hop = 0; ; hop += 1) {
			const hopHeaders = crossedOrigin ? stripSensitiveHeaders(baseHeaders) : baseHeaders;
			const response = await fetchImpl(current.href, {
				signal: opts.signal,
				headers: hopHeaders,
				redirect: "manual",
			});
			if (!REDIRECT_STATUSES.has(response.status)) return response;
			const location = response.headers?.get("location")?.trim();
			await safeCancelBody(response);
			if (!location) {
				throw new Error(
					`Redirect without Location from ${stripSensitiveQueryParams(current, secrets)} (HTTP ${response.status})`,
				);
			}
			if (hop >= maxRedirects) {
				throw new Error(
					`Too many redirects (max ${maxRedirects}) from ${stripSensitiveQueryParams(start, secrets)}`,
				);
			}
			let next = new URL(location, current);
			if (next.protocol !== "http:" && next.protocol !== "https:") {
				throw new Error(`Unsupported redirect protocol: ${next.protocol}`);
			}
			if (next.username || next.password) throw new Error("Redirect URL must not contain credentials");
			if (current.protocol === "https:" && next.protocol === "http:") {
				throw new Error(
					`Refused HTTPS to HTTP redirect downgrade from ${stripSensitiveQueryParams(current, secrets)}`,
				);
			}
			if (next.origin !== start.origin || next.origin !== current.origin || crossedOrigin) {
				crossedOrigin = true;
				next = assertSafeCrossOriginUrl(next, secrets);
			}
			if (visited.has(next.href)) {
				throw new Error(`Redirect loop detected from ${stripSensitiveQueryParams(start, secrets)}`);
			}
			visited.add(next.href);
			current = next;
		}
	} catch (error) {
		throw sanitizeError(error, secrets);
	}
}
