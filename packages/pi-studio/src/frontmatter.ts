import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { parseYamlFrontmatter } from "@gyoungwe/node-runtime/frontmatter-yaml";
import { isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { resolvePiAgentDir } from "@gyoungwe/node-runtime/pi-settings";

export interface ParsedSkillDocument {
	hasFrontmatter: boolean;
	name: string;
	description: string;
	license?: string;
	metadata: Record<string, string>;
	body: string;
	bodyBytes: number;
}

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export function sha256Text(content: string | Buffer): string {
	return sha256Hex(content);
}

export function resolveAgentDir(override?: string): string {
	return resolvePiAgentDir(process.env, override);
}

export function isPathInside(root: string, candidate: string): boolean {
	return isPathWithin(candidate, root);
}

export function isValidSlug(value: string): boolean {
	return SAFE_SLUG_RE.test(value) && !value.includes("..");
}

function asScalarString(value: unknown): string {
	if (typeof value === "string") return value.trim();
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return "";
}

export function parseSkillDocument(raw: string): ParsedSkillDocument {
	const { hasFrontmatter, frontmatter, body } = parseYamlFrontmatter(raw);
	if (!hasFrontmatter) {
		return {
			hasFrontmatter: false,
			name: "",
			description: "",
			metadata: {},
			body,
			bodyBytes: Buffer.byteLength(body, "utf8"),
		};
	}
	const name = asScalarString(frontmatter.name);
	const description = asScalarString(frontmatter.description);
	const license = asScalarString(frontmatter.license);
	const metadata: Record<string, string> = {};
	const rawMeta = frontmatter.metadata;
	if (rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)) {
		for (const [key, val] of Object.entries(rawMeta as Record<string, unknown>)) {
			const cleanKey = key.trim();
			if (cleanKey) metadata[cleanKey] = asScalarString(val);
		}
	}
	const resolvedLicense = license || metadata.license || undefined;
	return {
		hasFrontmatter: true,
		name,
		description,
		...(resolvedLicense ? { license: resolvedLicense } : {}),
		metadata,
		body,
		bodyBytes: Buffer.byteLength(body, "utf8"),
	};
}

export function extractSkillRelativeRefs(body: string): string[] {
	const found = new Set<string>();
	const pattern = /(?:`|\()((?:\.\/)?(?:references|scripts)\/[A-Za-z0-9._/-]+)(?:`|\))/gu;
	for (const match of body.matchAll(pattern)) {
		const rawPath = match[1];
		if (!rawPath) continue;
		const cleaned = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath;
		if (!cleaned.includes("*")) found.add(cleaned);
	}
	return [...found].sort();
}
