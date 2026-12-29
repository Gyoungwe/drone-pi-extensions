import { redactSecrets } from "@gyoungwe/node-runtime/scrub-secrets";
import { sanitizeApiKey } from "../host-credentials.js";
import type { LiteratureHit } from "./literature-providers.js";
import type { PublicHttpClient } from "./public-http.js";

function containsSecret(text: string): boolean {
	let found = false;
	redactSecrets(
		text,
		() => {
			found = true;
		},
		undefined,
		{ highEntropy: false },
	);
	return found;
}

export const doiPattern = /^10\.\d{4,9}\/[\w.():;/-]+$/i;
export function publicQuery(input: string) {
	const term = input.trim();
	if (
		!term ||
		term.length > 350 ||
		/[\p{Cc}@\\~]|\.\.|(?:bearer|password|api[_-]?key|token)\s*[:= ]/iu.test(term) ||
		containsSecret(term) ||
		(term.includes("/") && !doiPattern.test(term))
	)
		throw Error("Only public search terms or a DOI are allowed");
	return term;
}

const requests = { next: Promise.resolve() };
async function throttle(signal?: AbortSignal | null) {
	const previous = requests.next;
	requests.next = previous.then(() => new Promise<void>((resolve) => setTimeout(resolve, 350)));
	await previous;
	signal?.throwIfAborted();
}

export const metadataFetch: typeof fetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (
		url.origin === "https://eutils.ncbi.nlm.nih.gov" &&
		/^\/entrez\/eutils\/(esearch|esummary|efetch)\.fcgi$/.test(url.pathname)
	)
		await throttle(init?.signal);
	else if (url.origin !== "https://api.crossref.org" || !/^\/works(\/[^/]+)?$/.test(url.pathname))
		throw Error("Unsupported metadata endpoint");
	const timeout = AbortSignal.timeout(12000);
	return fetch(url, {
		redirect: "error",
		headers: { "user-agent": "PublicLiteratureSearch/1.0" },
		signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
	});
};

export async function abstracts(client: PublicHttpClient, hits: LiteratureHit[], apiKey?: string) {
	const ids = hits.flatMap((hit) => (hit.pmid && /^\d+$/.test(hit.pmid) ? [hit.pmid] : []));
	if (!ids.length) return;
	const url = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi");
	const params = new URLSearchParams({ db: "pubmed", retmode: "xml", id: ids.join(",") });
	const cleanKey = sanitizeApiKey(apiKey);
	if (cleanKey) params.set("api_key", cleanKey);
	url.search = params.toString();
	const xml = await client.getText(url);
	for (const article of xml.text.split("<PubmedArticle>").slice(1)) {
		const id = article.match(/<PMID\b[^>]*>(\d+)<\/PMID>/)?.[1];
		const hit = id && hits.find((item) => item.pmid === id);
		if (hit)
			hit.abstract = Array.from(
				article.matchAll(/<AbstractText\b[^>]*>([\s\S]*?)<\/AbstractText>/g),
				(match) => match[1]?.replaceAll(/<[^>]+>/g, ""),
			)
				.join(" ")
				.slice(0, 3000);
	}
}
