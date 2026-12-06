export interface SplitFrontmatterResult {
	readonly hasFrontmatter: boolean;
	readonly frontmatter: string;
	readonly body: string;
}

/** Split leading `---` YAML frontmatter block from markdown body. */
export function splitFrontmatterBlock(raw: string): SplitFrontmatterResult {
	const normalized = raw.replaceAll(/\r\n?/gu, "\n");
	if (!normalized.startsWith("---\n")) {
		return { hasFrontmatter: false, frontmatter: "", body: normalized.trim() };
	}
	const closingIdx = normalized.indexOf("\n---", 4);
	if (closingIdx < 0) {
		return { hasFrontmatter: false, frontmatter: "", body: normalized.trim() };
	}
	const frontmatter = normalized.slice(4, closingIdx);
	const afterClose = normalized.slice(closingIdx + 4);
	const body = afterClose.startsWith("\n") ? afterClose.slice(1).trim() : afterClose.trim();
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
