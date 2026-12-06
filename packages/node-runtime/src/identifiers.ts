const TRAILING_PUNCTUATION = /[.,;:)\]}>"'。，；：）】」』]+$/u;

function safeDecode(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

export function normalizeDoi(input: unknown): string | null {
	if (typeof input !== "string") return null;
	let text = input.trim();
	if (!text) return null;
	text = text.replace(/^doi\s*:\s*/iu, "").replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "");
	text = safeDecode(text).trim().replace(TRAILING_PUNCTUATION, "");
	return /^10\.\d{4,9}\/\S+$/u.test(text) ? text.toLowerCase() : null;
}

export function normalizePmid(input: unknown): string | null {
	if (typeof input !== "string" && typeof input !== "number") return null;
	let text = String(input).trim();
	if (!text || text.length > 256) return null;
	const url = text.match(
		/^https?:\/\/(?:www\.)?(?:pubmed\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pubmed)\/(\d+)\/?$/iu,
	);
	if (url?.[1]) text = url[1];
	text = text.replace(/^pmid\s*:?\s*/iu, "");
	if (!/^\d{1,9}$/u.test(text)) return null;
	return text.replace(/^0+/u, "") || null;
}

export function normalizePmcid(input: unknown, allowBareDigits = false): string | null {
	if (typeof input !== "string" && typeof input !== "number") return null;
	let text = String(input).trim();
	if (!text || text.length > 256) return null;
	const url =
		text.match(/\/pmc\/articles\/(PMC\d+)\/?/iu) ??
		text.match(/^https?:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/(PMC\d+)\/?$/iu);
	if (url?.[1]) text = url[1];
	text = text.replace(/^pmcid\s*:?\s*/iu, "");
	const pattern = allowBareDigits ? /^(?:PMC)?(\d{1,10})$/iu : /^PMC(\d{1,10})$/iu;
	const match = text.match(pattern);
	return match?.[1] ? `PMC${match[1]}` : null;
}
