import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export interface ParsedSkillDocument {
	hasFrontmatter: boolean;
	name: string;
	description: string;
	metadata: Record<string, string>;
	body: string;
	bodyBytes: number;
}

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export function sha256Text(content: string | Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

export function resolveAgentDir(override?: string): string {
	if (override && override.trim().length > 0) return resolve(override);
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (envDir && envDir.trim().length > 0) return resolve(envDir);
	return join(homedir(), ".pi", "agent");
}

export function isPathInside(root: string, candidate: string): boolean {
	const resolvedRoot = resolve(root);
	const resolvedCandidate = resolve(candidate);
	const rel = relative(resolvedRoot, resolvedCandidate);
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !isAbsolute(rel));
}

export function isValidSlug(value: string): boolean {
	return SAFE_SLUG_RE.test(value) && !value.includes("..");
}

function unquoteYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}

export function parseSkillDocument(raw: string): ParsedSkillDocument {
	const normalized = raw.replaceAll("\r\n", "\n");
	if (!normalized.startsWith("---\n")) {
		const body = normalized.trim();
		return {
			hasFrontmatter: false,
			name: "",
			description: "",
			metadata: {},
			body,
			bodyBytes: Buffer.byteLength(body, "utf8"),
		};
	}
	const closingIdx = normalized.indexOf("\n---", 4);
	if (closingIdx < 0) {
		const body = normalized.trim();
		return {
			hasFrontmatter: false,
			name: "",
			description: "",
			metadata: {},
			body,
			bodyBytes: Buffer.byteLength(body, "utf8"),
		};
	}
	const fmBlock = normalized.slice(4, closingIdx);
	const afterClose = normalized.slice(closingIdx + 4);
	const body = afterClose.startsWith("\n") ? afterClose.slice(1).trim() : afterClose.trim();
	let name = "";
	let description = "";
	const metadata: Record<string, string> = {};
	let inMetadata = false;
	for (const line of fmBlock.split("\n")) {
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
		else if (key === "metadata" && val === "") inMetadata = true;
	}
	return {
		hasFrontmatter: true,
		name,
		description,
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
