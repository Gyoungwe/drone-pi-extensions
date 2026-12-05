/**
 * Readable text from HTML, moved from Drone's `webfetch` (T768f): drops script/style and page
 * chrome (nav, aside, footer, form), prefers the main/article region, keeps links as
 * [text](href), fences code blocks and breaks lines at block tags.
 */

/** The longest <main>/<article> when it holds at least 200 characters (an empty SPA shell
 *  does not), else the whole page. Lazy regexes stop early on nested tags; the longest match
 *  is enough for a heuristic. */
function pickMainRegion(html: string): string {
	let best = "";
	for (const re of [/<main\b[^>]*>[\s\S]*?<\/main>/gi, /<article\b[^>]*>[\s\S]*?<\/article>/gi]) {
		for (const m of html.matchAll(re)) {
			if (m[0].length > best.length) best = m[0];
		}
	}
	return best.length >= 200 ? best : html;
}

export function htmlToText(html: string): string {
	let s = pickMainRegion(html)
		.replaceAll(/<!--[\s\S]*?-->/g, "")
		.replaceAll(/<(script|style|noscript|template|svg|head)[\s\S]*?<\/\1>/gi, "")
		.replaceAll(/<(nav|aside|footer|form)[\s\S]*?<\/\1>/gi, "")
		.replaceAll(/<a[^>]*>\s*skip to (?:content|main)[^<]*<\/a>/gi, "")
		.replaceAll(/<pre[\s\S]*?<\/pre>/gi, (block) => {
			const code = block.replaceAll(/<[^>]*>/g, "").trim();
			return code ? `\n\`\`\`\n${code}\n\`\`\`\n` : "";
		})
		.replaceAll(
			/<code[^>]*>([\s\S]*?)<\/code>/gi,
			(_, code: string) => `\`${code.replaceAll(/<[^>]*>/g, "")}\``,
		)
		.replaceAll(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, text: string) => {
			const label = text.replaceAll(/<[^>]*>/g, "").trim();
			return label ? `[${label}](${href})` : "";
		})
		.replaceAll(/<h([1-6])[^>]*>/gi, (_, level: string) => `\n${"#".repeat(Number(level))} `)
		.replaceAll(/<li[^>]*>/gi, "\n- ")
		.replaceAll(
			/<br\s*\/?>|<hr\s*\/?>|<\/(p|div|li|ul|ol|h[1-6]|table|blockquote|section|article|header|footer|form|dl|dt|dd|details|summary)>/gi,
			"\n",
		)
		.replaceAll(/<[^>]*>/g, "")
		.replaceAll(
			/&lt;|&gt;|&quot;|&apos;|&#(\d+);|&#x([0-9a-f]+);|&amp;|&nbsp;/gi,
			(match, dec: string, hex: string) => {
				switch (match) {
					case "&lt;":
						return "<";
					case "&gt;":
						return ">";
					case "&quot;":
						return '"';
					case "&apos;":
						return "'";
					case "&amp;":
						return "&";
					case "&nbsp;":
						return " ";
					default:
						if (dec) return String.fromCodePoint(Number(dec));
						if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
						return match;
				}
			},
		);
	s = s
		.replaceAll(/[ \t]+\n/g, "\n")
		.replaceAll(/\n{2,}/g, "\n")
		.replaceAll(/ {2,}/g, " ")
		.trim();
	return s;
}
