import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
	REDACTED,
	redactSecrets,
	type SecretKind,
	type TokenKind,
} from "@gyoungwe/node-runtime/scrub-secrets";
import {
	type MemoryClaim,
	type MemorySource,
	type MemorySourceKind,
	normalizeMemorySources,
} from "./entries.js";

export const DURABLE_MEMORY_MARKER = "<!-- drone:durable-memory -->";

const DURABLE_MARKER_TEST_RE = /<!--[^>]*drone:durable-memory[^>]*-->/iu;
const SECTION_TAG_TEST_RE = /<(?:\/\s*)?[a-zA-Z][a-zA-Z0-9_.:-]*(?:[\s/][^>]*)?>/u;
const DURABLE_MARKER_REPLACE_RE = /<!--[^>]*drone:durable-memory[^>]*-->/giu;
const SECTION_TAG_REPLACE_RE = /<(?:\/\s*)?[a-zA-Z][a-zA-Z0-9_.:-]*(?:[\s/][^>]*)?>/gu;

const SECRET_KIND_LABELS: Record<SecretKind | TokenKind, string> = {
	privateKey: "private key block",
	authHeader: "authorization header or Bearer token",
	secretFlag: "credential flag",
	secretAssignment: "explicit credential assignment",
	urlCredential: "URL credential",
	knownToken: "known API token",
	highEntropy: "high-entropy secret",
};

const FACT_SOURCE_KINDS: ReadonlySet<MemorySourceKind> = new Set([
	"artifact",
	"doi",
	"url",
	"wiki",
	"zotero",
]);

export interface MemoryWriteValidationFields {
	readonly name: string;
	readonly description?: string;
	readonly body: string;
	readonly sources?: readonly MemorySource[];
}

export type MemoryWriteValidationResult =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly category: "credential" | "unicode" | "tag";
			readonly reason: string;
	  };

export interface ClaimResolution {
	readonly claim: MemoryClaim;
	readonly downgraded: boolean;
	readonly reason?: string;
}

function detectInvisibleUnicode(text: string): string | null {
	for (let i = 0; i < text.length; ) {
		const cp = text.codePointAt(i);
		if (cp === undefined) break;
		i += cp > 0xffff ? 2 : 1;
		const hex = `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
		if ((cp >= 0x200b && cp <= 0x200f) || cp === 0xfeff || cp === 0x2060)
			return `zero-width character (${hex})`;
		if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x061c)
			return `bidirectional control character (${hex})`;
		if (cp >= 0xe0000 && cp <= 0xe007f) return `Unicode tag character (${hex})`;
		if (
			(cp <= 0x1f && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
			cp === 0x7f ||
			(cp >= 0x80 && cp <= 0x9f)
		)
			return `control character (${hex})`;
	}
	return null;
}

function detectCredentialLabel(text: string): string | null {
	let matchedKind: SecretKind | TokenKind | undefined;
	redactSecrets(
		text,
		(kind) => {
			matchedKind ??= kind;
		},
		REDACTED,
		{ highEntropy: false },
	);
	return matchedKind ? SECRET_KIND_LABELS[matchedKind] : null;
}

export function containsCredential(text: string): boolean {
	return detectCredentialLabel(text) !== null;
}

function checkField(fieldName: string, text: string): MemoryWriteValidationResult {
	const credentialLabel = detectCredentialLabel(text);
	if (credentialLabel) {
		return {
			ok: false,
			category: "credential",
			reason: `memory write rejected (credential): ${fieldName} contains a ${credentialLabel}`,
		};
	}
	const unicodeIssue = detectInvisibleUnicode(text);
	if (unicodeIssue) {
		return {
			ok: false,
			category: "unicode",
			reason: `memory write rejected (invisible unicode): ${fieldName} contains ${unicodeIssue}`,
		};
	}
	if (DURABLE_MARKER_TEST_RE.test(text) || SECTION_TAG_TEST_RE.test(text)) {
		return {
			ok: false,
			category: "tag",
			reason: `memory write rejected (section tag): ${fieldName} contains a disallowed XML/HTML tag or memory marker`,
		};
	}
	return { ok: true };
}

/** Validate user-controlled fields before persisting to durable memory. */
export function validateMemoryWrite(fields: MemoryWriteValidationFields): MemoryWriteValidationResult {
	const entries: Array<readonly [string, string | undefined]> = [
		["name", fields.name],
		["description", fields.description],
		["body", fields.body],
	];
	for (const source of fields.sources ?? []) {
		entries.push(["sources.ref", source.ref], ["sources.label", source.label]);
	}
	for (const [label, value] of entries) {
		if (!value) continue;
		const res = checkField(label, value);
		if (!res.ok) return res;
	}
	return { ok: true };
}

export function assertSafeMemoryWrite(fields: MemoryWriteValidationFields): void {
	const result = validateMemoryWrite(fields);
	if (!result.ok) throw new Error(result.reason);
}

/** Escape XML/HTML section tags and durable-memory markers before injecting into system prompts. */
export function escapePromptTags(text: string): string {
	return text
		.replaceAll(DURABLE_MARKER_REPLACE_RE, (match) => match.replaceAll("<", "&lt;").replaceAll(">", "&gt;"))
		.replaceAll(SECTION_TAG_REPLACE_RE, (match) => match.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
}

function isInsideRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

function isValidProjectArtifact(projectPath: string, ref: string): boolean {
	const root = resolve(projectPath);
	const target = resolve(root, ref);
	if (!isInsideRoot(root, target) || !existsSync(target)) return false;
	try {
		const realRoot = realpathSync(root);
		const realTarget = realpathSync(target);
		return isInsideRoot(realRoot, realTarget) && statSync(realTarget).isFile();
	} catch {
		return false;
	}
}

function isValidUrlRef(ref: string): boolean {
	try {
		const parsed = new URL(ref);
		return (
			(parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "ftp:") &&
			Boolean(parsed.hostname)
		);
	} catch {
		return false;
	}
}

function isValidFactSource(source: MemorySource, projectPath: string): boolean {
	if (!FACT_SOURCE_KINDS.has(source.kind)) return false;
	const ref = source.ref.trim();
	if (!ref) return false;
	if (source.kind === "artifact") return isValidProjectArtifact(projectPath, ref);
	if (source.kind === "url") return isValidUrlRef(ref);
	return true;
}

/** Downgrade `claim: "fact"` to `"judgment"` unless backed by at least one valid provenance source. */
export function resolveMemoryClaim(
	claim: MemoryClaim | undefined,
	sources: readonly MemorySource[] | undefined,
	projectPath: string,
): ClaimResolution {
	if (claim !== "fact") return { claim: claim ?? "judgment", downgraded: false };
	const persisted = normalizeMemorySources(sources);
	if (persisted.some((source) => isValidFactSource(source, projectPath)))
		return { claim: "fact", downgraded: false };
	return {
		claim: "judgment",
		downgraded: true,
		reason:
			'claim "fact" downgraded to "judgment": requires at least one valid source (existing project-local artifact file, doi, http(s)/ftp url, wiki, or zotero).',
	};
}
