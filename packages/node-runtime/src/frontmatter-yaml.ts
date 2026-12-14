import { parse as parseYaml } from "yaml";
import { splitFrontmatterBlock } from "./frontmatter.js";

export interface ParsedYamlFrontmatter<T extends Record<string, unknown> = Record<string, unknown>> {
	readonly hasFrontmatter: boolean;
	readonly frontmatter: T;
	readonly body: string;
}

/** Parse leading YAML frontmatter via `yaml` package and return structured data + trimmed body. */
export function parseYamlFrontmatter<T extends Record<string, unknown> = Record<string, unknown>>(
	raw: string,
): ParsedYamlFrontmatter<T> {
	const { hasFrontmatter, frontmatter, body } = splitFrontmatterBlock(raw);
	if (!hasFrontmatter) {
		return { hasFrontmatter: false, frontmatter: {} as T, body };
	}
	try {
		const parsed: unknown = parseYaml(frontmatter);
		const record =
			parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : ({} as T);
		return { hasFrontmatter: true, frontmatter: record, body };
	} catch {
		return { hasFrontmatter: true, frontmatter: {} as T, body };
	}
}
