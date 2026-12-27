export interface SplitFrontmatterResult {
	readonly hasFrontmatter: boolean;
	readonly frontmatter: string;
	readonly body: string;
}

/** Split leading `---` YAML frontmatter block from markdown body. */
export function splitFrontmatterBlock(raw: string): SplitFrontmatterResult {
	const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
	const normalized = withoutBom.replaceAll(/\r\n?/gu, "\n");
	if (!normalized.startsWith("---\n")) {
		return { hasFrontmatter: false, frontmatter: "", body: normalized.trim() };
	}
	const closingMatch = /\n---(?:\n|$)/u.exec(normalized.slice(3));
	if (!closingMatch) {
		return { hasFrontmatter: false, frontmatter: "", body: normalized.trim() };
	}
	const closingIdx = 3 + closingMatch.index;
	const frontmatter = normalized.slice(4, closingIdx);
	const body = normalized.slice(closingIdx + closingMatch[0].length).trim();
	return { hasFrontmatter: true, frontmatter, body };
}

export function unquoteYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}
