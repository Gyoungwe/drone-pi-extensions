import http from "node:http";
import https from "node:https";
import { Readable, type Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { WEB_READ } from "../tool-meta.js";
import { htmlToText } from "./html-to-text.js";
import { assertPublicUrl, type Cidr, FAKE_IP_CIDR, guardedLookup } from "./ip-guard.js";

/**
 * `fetch_content{url}`: Drone's `webfetch` moved into pi-research (T768f). It reads one public
 * page as readable text; the SSRF guard checks the URL and every redirect hop.
 */

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const DEFAULT_MAX_CHARS = 30_000;
/** Real redirects only; 300/304/305 carry no Location semantics and fail as non-2xx. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Types decoded as text; PDFs, images and archives are not, to keep noise out of context. */
const TEXTUAL_CONTENT_TYPE =
	/^text\/|application\/(json|[\w.+-]*\+json|xml|[\w.+-]*\+xml|xhtml\+xml|javascript|x-javascript|ecmascript|yaml|x-yaml|x-www-form-urlencoded)/i;

/** `details` of a `fetch_content` result. */
export interface FetchContentDetails {
	url: string;
	finalUrl: string;
	status: number;
	contentType: string;
	/** Bytes read from the response (at most 2 MiB). */
	fetchedBytes: number;
	/** UTF-8 bytes of the returned text after truncation. */
	bytes: number;
	truncated: boolean;
}

interface Fetched {
	response: Response;
	url: URL;
}

/** What global fetch sent by default; some sites (Wikipedia) refuse requests without a User-Agent. */
const REQUEST_HEADERS = { accept: "*/*", "accept-encoding": "gzip, deflate, br", "user-agent": "node" };
const DECODERS: Record<string, () => Transform> = {
	gzip: createGunzip,
	"x-gzip": createGunzip,
	deflate: createInflate,
	br: createBrotliDecompress,
};

/**
 * One GET through node:http(s) with `guardedLookup`, so the socket connects only to an address
 * that passed the guard (global fetch would resolve again unchecked). No redirect is followed.
 */
function getOnce(url: URL, signal: AbortSignal, lookup: ReturnType<typeof guardedLookup>): Promise<Response> {
	const client = url.protocol === "https:" ? https : http;
	return new Promise((resolve, reject) => {
		const request = client.get(url, { lookup, signal, agent: false, headers: REQUEST_HEADERS }, (message) => {
			const headers = new Headers();
			for (const [name, value] of Object.entries(message.headers))
				for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
					headers.append(name, item);
			const decoder = DECODERS[(message.headers["content-encoding"] ?? "").trim().toLowerCase()];
			const empty = message.statusCode === 204 || message.statusCode === 304;
			if (empty) message.resume();
			let stream: Readable = message;
			if (decoder) {
				const transform = decoder();
				message.on("error", (error) => transform.destroy(error));
				stream = message.pipe(transform);
			}
			const body = empty ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>);
			resolve(
				new Response(body, { status: message.statusCode ?? 0, statusText: message.statusMessage, headers }),
			);
		});
		request.on("error", reject);
	});
}

/** GET that follows redirects by hand and checks each hop again. */
async function fetchPublic(start: URL, signal: AbortSignal, allowRanges: readonly Cidr[]): Promise<Fetched> {
	const lookup = guardedLookup(allowRanges);
	let url = start;
	for (let hop = 0; ; hop++) {
		const response = await getOnce(url, signal, lookup);
		if (!REDIRECT_STATUSES.has(response.status)) return { response, url };
		const location = response.headers.get("location");
		await response.body?.cancel();
		if (!location)
			throw new Error(
				`fetch_content: redirect without Location from ${url.href} (status ${response.status})`,
			);
		if (hop >= MAX_REDIRECTS) throw new Error(`fetch_content: too many redirects (max ${MAX_REDIRECTS})`);
		url = await assertPublicUrl(new URL(location, url).href, allowRanges);
	}
}

/** The body up to MAX_BYTES, decoded with the declared charset (UTF-8 when unknown). */
async function readBody(response: Response): Promise<{ text: string; bytes: number }> {
	const charset = /charset=([\w-]+)/i.exec(response.headers.get("content-type") ?? "")?.[1];
	const decoder = new TextDecoder(charset && isTextDecoderLabel(charset) ? charset : undefined);
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		const room = MAX_BYTES - total;
		chunks.push(value.length > room ? value.subarray(0, room) : value);
		total += Math.min(value.length, room);
		if (total >= MAX_BYTES) {
			await reader.cancel();
			break;
		}
	}
	return { text: decoder.decode(Buffer.concat(chunks)), bytes: total };
}

function isTextDecoderLabel(label: string): boolean {
	try {
		new TextDecoder(label);
		return true;
	} catch {
		// An unknown label means the page is decoded as UTF-8.
		return false;
	}
}

/** GitHub blob pages are fetched from the raw host (same content, no page chrome). */
function rewriteUrl(url: string): string {
	const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/(.+?)(?:[?#].*)?$/.exec(url);
	return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}` : url;
}

function abortMessage(error: unknown, signal: AbortSignal | undefined): Error | undefined {
	// undici rejects with the signal's reason: AbortError when the user stops, TimeoutError on timeout.
	if (!(error instanceof Error) || (error.name !== "AbortError" && error.name !== "TimeoutError"))
		return undefined;
	return new Error(
		signal?.aborted ? "fetch_content aborted by user" : `fetch_content timed out after ${TIMEOUT_MS / 1000}s`,
	);
}

export async function fetchContent(
	params: { url: string; maxChars?: number },
	signal: AbortSignal | undefined,
	allowRanges: readonly Cidr[],
) {
	const maxChars = params.maxChars ?? DEFAULT_MAX_CHARS;
	const start = await assertPublicUrl(rewriteUrl(params.url), allowRanges);
	const combined = signal
		? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
		: AbortSignal.timeout(TIMEOUT_MS);
	let fetched: Fetched;
	let body: { text: string; bytes: number };
	try {
		fetched = await fetchPublic(start, combined, allowRanges);
		const { response, url } = fetched;
		if (response.status < 200 || response.status >= 300) {
			await response.body?.cancel();
			throw new Error(`fetch_content: HTTP ${response.status} ${response.statusText} for ${url.href}`);
		}
		body = await readBody(response);
	} catch (error) {
		throw abortMessage(error, signal) ?? error;
	}
	const contentType = fetched.response.headers.get("content-type") ?? "";
	const base = {
		url: params.url,
		finalUrl: fetched.url.href,
		status: fetched.response.status,
		contentType,
		fetchedBytes: body.bytes,
	};
	if (contentType && !TEXTUAL_CONTENT_TYPE.test(contentType)) {
		const text = `(binary content: ${contentType}, ${body.bytes} bytes fetched — not extracted; download the file to inspect it locally)`;
		return { content: [{ type: "text" as const, text }], details: { ...base, bytes: 0, truncated: false } };
	}
	let text = /text\/html|application\/xhtml\+xml/i.test(contentType) ? htmlToText(body.text) : body.text;
	const truncated = text.length > maxChars;
	if (truncated) text = `${text.slice(0, maxChars)}\n\n[truncated: ${maxChars} of ${text.length} characters]`;
	const details: FetchContentDetails = { ...base, bytes: Buffer.byteLength(text, "utf8"), truncated };
	return { content: [{ type: "text" as const, text: text || "(empty page)" }], details };
}

const parameters = {
	type: "object",
	properties: {
		url: { type: "string", description: "The http:// or https:// URL to fetch" },
		maxChars: {
			type: "integer",
			minimum: 1000,
			maximum: 200_000,
			description: `Maximum characters to return (default ${DEFAULT_MAX_CHARS})`,
		},
	},
	required: ["url"],
	additionalProperties: false,
} as const;

/** `allowRanges` adds IPv4 ranges that pass the guard; the fake-ip proxy range always does. */
export function registerFetchContentTool(
	pi: { registerTool(tool: object): void },
	allowRanges: readonly Cidr[] = [],
) {
	const ranges = [FAKE_IP_CIDR, ...allowRanges];
	pi.registerTool({
		name: "fetch_content",
		label: "Fetch Content",
		...WEB_READ,
		description:
			"Fetch one public web page (http/https) and return its readable text as markdown, without navigation and footer boilerplate. GitHub file pages are fetched as raw source. Refuses private, loopback and link-local addresses, also after redirects. Binary content (PDF, images, archives) is not extracted.（抓取公开网页正文转Markdown）",
		promptSnippet: "fetch_content({url})",
		parameters,
		execute: (_id: string, params: { url: string; maxChars?: number }, signal?: AbortSignal) =>
			fetchContent(params, signal, ranges),
	});
}
