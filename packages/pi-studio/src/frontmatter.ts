import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { splitFrontmatterBlock, unquoteYamlScalar } from "@gyoungwe/node-runtime/frontmatter";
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

export function parseSkillDocument(raw: string): ParsedSkillDocument {
	const { hasFrontmatter, frontmatter, body } = splitFrontmatterBlock(raw);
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
	let name = "";
	let description = "";
	let license = "";
	const metadata: Record<string, string> = {};
	let inMetadata = false;
	for (const line of frontmatter.split("\n")) {
		if (!line.trim() || line.trim().startsWith("#")) continue;
		if (inMetadata && /^\s{2,}[A-Za-z0-9_-]+\s*:/u.test(line)) {
			const idx = line.indexOf(":");
			const key = line.slice(0, idx).trim();
			const val = unquoteYamlScalar(line.slice(idx + 1));
			if (key) metadata[key] = val;
			continue;
		}
		inMetadata = false;
		const colonIdx = line.indexOf(":");
		if (colonIdx <= 0) continue;
		const key = line.slice(0, colonIdx).trim();
		const val = unquoteYamlScalar(line.slice(colonIdx + 1));
		if (key === "name") name = val;
		else if (key === "description") description = val;
		else if (key === "license") license = val;
		else if (key === "metadata" && val === "") inMetadata = true;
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
