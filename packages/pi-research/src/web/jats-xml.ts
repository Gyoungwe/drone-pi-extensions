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

const MAX_JATS_XML_CHARS = 10_000_000;
const MAX_SEC_DEPTH = 64;

function stripXmlNonContent(xml: string): string {
	return xml
		.replaceAll(/<!DOCTYPE[\s\S]*?(?:\]\s*>|>)/giu, "")
		.replaceAll(/<!--[\s\S]*?-->/gu, "")
		.replaceAll(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, "$1");
}

export function xmlToPlainText(fragment: string): string {
	const withBreaks = stripXmlNonContent(fragment)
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
		const isSelfClosing = !isClose && /\/\s*$/u.test(attrs);
		if (isSelfClosing) continue;
		const index = match.index ?? 0;
		if (!isClose) {
			if (depth >= MAX_SEC_DEPTH) {
				throw new Error(`JATS XML <sec> nesting depth exceeded limit (${MAX_SEC_DEPTH})`);
			}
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
	if (xml.length > MAX_JATS_XML_CHARS) {
		throw new Error(`JATS XML exceeded maximum supported length (${MAX_JATS_XML_CHARS} chars)`);
	}
	const cleanedXml = stripXmlNonContent(xml);
	const title = firstTagContent(cleanedXml, "article-title");
	const journal = firstTagContent(cleanedXml, "journal-title");
	const sections: FulltextSection[] = [];
	const abstractMatch = /<abstract\b[^>]*>([\s\S]*?)<\/abstract>/iu.exec(cleanedXml);
	if (abstractMatch?.[1]) {
		const text = xmlToPlainText(abstractMatch[1]);
		if (text)
			sections.push({ index: 0, title: "Abstract", secType: "abstract", charCount: text.length, text });
	}
	const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(cleanedXml);
	if (bodyMatch?.[1]) {
		const topSecs = extractTopLevelSections(bodyMatch[1]);
		if (topSecs.length) {
			for (const sec of topSecs) {
				const nestedSecIdx = sec.innerXml.search(/<sec\b/iu);
				const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(sec.innerXml);
				const directTitleMatch =
					titleMatch && (nestedSecIdx === -1 || (titleMatch.index ?? 0) < nestedSecIdx) ? titleMatch : null;
				const secTitle = directTitleMatch?.[1] ? cleanText(xmlToPlainText(directTitleMatch[1])) : undefined;
				const rest = directTitleMatch
					? `${sec.innerXml.slice(0, directTitleMatch.index)}${sec.innerXml.slice((directTitleMatch.index ?? 0) + directTitleMatch[0].length)}`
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
