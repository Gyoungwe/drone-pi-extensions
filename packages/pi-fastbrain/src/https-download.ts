export type BoundedResponse = Pick<Response, "ok"> &
	Partial<Pick<Response, "status" | "headers" | "body" | "text" | "arrayBuffer">>;

export type HttpsDownloadFetcher = (
	url: string,
	init: { signal: AbortSignal; headers: Record<string, string>; redirect: "manual"; method?: string },
) => Promise<BoundedResponse>;

export interface FollowRedirectsOptions {
	readonly fetcher?: HttpsDownloadFetcher;
	readonly headers: Record<string, string>;
	readonly signal: AbortSignal;
	readonly maxRedirects?: number;
	readonly method?: string;
	readonly validateRedirect?: (location: string, currentUrl: URL) => URL;
	readonly missingLocationError?: () => Error;
	readonly tooManyRedirectsError?: () => Error;
}

export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 4096;
const SENSITIVE_REDIRECT_HEADERS = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key"]);

function headersForHop(
	headers: Record<string, string>,
	origin: string,
	startOrigin: string,
): Record<string, string> {
	if (origin === startOrigin) return headers;
	return Object.fromEntries(
		Object.entries(headers).filter(([key]) => !SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())),
	);
}

/** Parse a user-supplied download URL; only credential-free `https:` URLs are accepted. */
export function parseHttpsUrl(value: string, base?: URL): URL {
	const url = value.length <= MAX_URL_LENGTH ? URL.parse(value.trim(), base?.href) : null;
	if (url?.protocol !== "https:" || !url.hostname || url.username || url.password)
		throw new Error("Only https:// URLs without credentials can be downloaded");
	return url;
}

/** Follow manual redirects up to `maxRedirects`, validating every hop via `validateRedirect`. */
export async function followRedirects(
	start: URL,
	options: FollowRedirectsOptions,
): Promise<{ response: BoundedResponse; url: URL }> {
	const fetcher = options.fetcher ?? fetch;
	const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
	const validate = options.validateRedirect ?? ((loc: string, base: URL) => parseHttpsUrl(loc, base));
	let url = start;
	for (let hop = 0; ; hop++) {
		options.signal.throwIfAborted();
		const response = await fetcher(url.href, {
			...(options.method ? { method: options.method } : {}),
			signal: options.signal,
			headers: headersForHop(options.headers, url.origin, start.origin),
			redirect: "manual",
		});
		if (!REDIRECT_STATUSES.has(response.status ?? 0)) return { response, url };
		const location = response.headers?.get("location")?.trim();
		await response.body?.cancel().catch(() => undefined);
		if (!location) {
			throw options.missingLocationError?.() ?? new Error("Download redirect is invalid");
		}
		if (hop === maxRedirects) {
			throw options.tooManyRedirectsError?.() ?? new Error("Download redirect is invalid");
		}
		url = validate(location, url);
	}
}
