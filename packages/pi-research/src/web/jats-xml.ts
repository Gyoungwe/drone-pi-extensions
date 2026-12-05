import { cleanText, decodeXmlEntities } from "./public-http.js";

/**
 * JATS XML `<article>` section parser and section-name matcher for `literature_fulltext` (T811c).
 * Matches both `@sec-type` attributes and child `<title>` text (case-insensitive), because many
 * Europe PMC JATS articles omit `sec-type` on Introduction/Methods/Results/Discussion.
 */

export interface FulltextSection {
	index: number;
	title: string;
	secType?: string;
	charCount: number;
	text: string;
}

export interface FulltextOutlineEntry {
	index: number;
	title: string;
	secType?: string;
	charCount: number;
}

const SECTION_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
	abstract: ["abstract", "summary"],
	introduction: ["introduction", "intro", "background"],
	methods: [
		"methods",
		"materials and methods",
		"materials & methods",
		"experimental",
		"experimental procedures",
		"methodology",
		"patients and methods",
		"star methods",
		"online methods",
	],
	results: ["results", "findings"],
	discussion: ["discussion", "results and discussion"],
	conclusion: ["conclusion", "conclusions", "concluding remarks"],
	data_availability: ["data availability", "data and code availability", "code availability", "availability"],
	acknowledgments: ["acknowledgments", "acknowledgements", "ack"],
});

export function xmlToPlainText(fragment: string): string {
	const withBreaks = fragment
		.replaceAll(/<\/(?:p|title|sec|tr|li|caption)>/giu, "\n\n")
		.replaceAll(/<br\s*\/?>/giu, "\n")
		.replaceAll(/<[^>]+>/gu, " ");
	return decodeXmlEntities(withBreaks)
		.replaceAll(/[ \t]+\n/gu, "\n")
		.replaceAll(/\n[ \t]+/gu, "\n")
		.replaceAll(/[ \t]{2,}/gu, " ")
		.replaceAll(/\n{3,}/gu, "\n\n")
		.trim();
}

function firstTagContent(xml: string, tag: string): string | undefined {
	const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "iu").exec(xml);
	return match?.[1] ? cleanText(xmlToPlainText(match[1])) : undefined;
}

function extractTopLevelSections(bodyXml: string): Array<{ secType?: string; innerXml: string }> {
	const result: Array<{ secType?: string; innerXml: string }> = [];
	const tagRe = /<(\/?)sec\b([^>]*)>/giu;
	let depth = 0;
	let contentStart = -1;
	let currentSecType: string | undefined;
	for (const match of bodyXml.matchAll(tagRe)) {
		const isClose = match[1] === "/";
		const attrs = match[2] ?? "";
		const index = match.index ?? 0;
		if (!isClose) {
			if (depth === 0) {
				contentStart = index + match[0].length;
				const typeMatch = /\bsec-type=["']([^"']+)["']/iu.exec(attrs);
				currentSecType = typeMatch?.[1]?.trim().toLowerCase() || undefined;
			}
			depth++;
		} else if (depth > 0) {
			depth--;
			if (depth === 0 && contentStart >= 0) {
				result.push({ secType: currentSecType, innerXml: bodyXml.slice(contentStart, index) });
				contentStart = -1;
				currentSecType = undefined;
			}
		}
	}
	return result;
}

export function parseJatsArticle(xml: string): {
	title?: string;
	journal?: string;
	sections: FulltextSection[];
} {
	const title = firstTagContent(xml, "article-title");
	const journal = firstTagContent(xml, "journal-title");
	const sections: FulltextSection[] = [];
	const abstractMatch = /<abstract\b[^>]*>([\s\S]*?)<\/abstract>/iu.exec(xml);
	if (abstractMatch?.[1]) {
		const text = xmlToPlainText(abstractMatch[1]);
		if (text)
			sections.push({ index: 0, title: "Abstract", secType: "abstract", charCount: text.length, text });
	}
	const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(xml);
	if (bodyMatch?.[1]) {
		const topSecs = extractTopLevelSections(bodyMatch[1]);
		if (topSecs.length) {
			for (const sec of topSecs) {
				const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(sec.innerXml);
				const secTitle = titleMatch?.[1] ? cleanText(xmlToPlainText(titleMatch[1])) : undefined;
				const rest = titleMatch
					? `${sec.innerXml.slice(0, titleMatch.index)}${sec.innerXml.slice((titleMatch.index ?? 0) + titleMatch[0].length)}`
					: sec.innerXml;
				const text = xmlToPlainText(rest);
				if (!text && !secTitle) continue;
				sections.push({
					index: sections.length,
					title: secTitle ?? sec.secType ?? `Section ${sections.length + 1}`,
					...(sec.secType ? { secType: sec.secType } : {}),
					charCount: text.length,
					text,
				});
			}
		} else {
			const plainBody = xmlToPlainText(bodyMatch[1]);
			if (plainBody)
				sections.push({
					index: sections.length,
					title: "Body",
					charCount: plainBody.length,
					text: plainBody,
				});
		}
	}
	return { title, journal, sections };
}

function normalizeSectionToken(value: string): string {
	return value
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/gu, " ")
		.trim();
}

export function sectionMatchesQuery(section: FulltextSection, requested: string): boolean {
	const queryNorm = normalizeSectionToken(requested);
	if (!queryNorm) return false;
	const candidates = [section.title, section.secType ?? ""].map(normalizeSectionToken).filter(Boolean);
	for (const candidate of candidates) {
		if (candidate === queryNorm || candidate.includes(queryNorm)) return true;
	}
	for (const [canonical, aliases] of Object.entries(SECTION_ALIASES)) {
		const queryInGroup =
			normalizeSectionToken(canonical) === queryNorm ||
			aliases.some((a) => normalizeSectionToken(a) === queryNorm);
		if (!queryInGroup) continue;
		if (
			candidates.some(
				(c) =>
					c === normalizeSectionToken(canonical) ||
					aliases.some((a) => c === normalizeSectionToken(a) || c.includes(normalizeSectionToken(a))),
			)
		)
			return true;
	}
	return false;
}
