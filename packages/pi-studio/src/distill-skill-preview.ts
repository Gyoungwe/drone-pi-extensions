import {
	hasBlockingSecurityFindings,
	hasControlChars,
	type SecurityFinding,
	scanTextSecurity,
} from "./content-scan.js";
import type { VerifyCheckItem } from "./contracts.js";
import { isValidSlug, sha256Text } from "./frontmatter.js";
import { verifySkillMarkdownStatic } from "./verify-static.js";

export const MAX_DISTILLED_DESCRIPTION_CHARS = 350;
export const MAX_DISTILLED_BODY_BYTES = 2048;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const WINDOWS_RESERVED_SLUG_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const RAW_HTML_TAG_RE = /<\/?[A-Za-z!?]/u;
const HTML_ENTITY_RE = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/iu;
const INVALID_PERCENT_RE = /%(?![0-9a-f]{2})/iu;
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data|file)\s*:/iu;
const ABSOLUTE_OR_DRIVE_RE = /^(?:[/\\]|[A-Za-z]:)/u;
const MD_REF_LINK_RE = /\[(?:\\.|[^\]\\\n])+\]:\s*(?:<((?:\\.|[^>\n])+)>|(\S+))/gu;
const AUTOLINK_SCHEME_RE = /<\s*(?:javascript|vbscript|data|file)\s*:[^>\n]*>/iu;
const MAX_URL_DECODE_ROUNDS = 4;
const TEXT_CONTROL_OPTS = { allowTabNewline: true, includeLineSeparators: true } as const;

export interface DistillSkillPreviewInput {
	readonly slug: string;
	readonly description: string;
	readonly steps: readonly string[];
	readonly capsuleSha256?: string;
	readonly environmentDeps?: readonly string[];
	readonly qcAssertions?: readonly string[];
}

export interface DistillSkillPreviewResult {
	readonly ok: boolean;
	readonly slug: string;
	readonly markdown: string;
	readonly sha256: string;
	readonly descriptionLength: number;
	readonly bodyBytes: number;
	readonly checks: readonly VerifyCheckItem[];
	readonly securityFindings: readonly SecurityFinding[];
	readonly errors: readonly string[];
}

function cleanSingleLine(value: string): string {
	return value.replaceAll(/\s+/gu, " ").trim();
}

function parseTextList(raw: unknown, field: string, errors: string[]): string[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		errors.push(`${field} must be an array of strings`);
		return [];
	}
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") {
			errors.push(`${field} must contain only strings`);
			continue;
		}
		if (hasControlChars(item, TEXT_CONTROL_OPTS)) {
			errors.push(`${field} must not contain control characters`);
			continue;
		}
		const cleaned = cleanSingleLine(item);
		if (cleaned) out.push(cleaned);
	}
	return out;
}

function stripInlineCodeSpansOnLine(line: string): string {
	let out = "";
	for (let i = 0; i < line.length; ) {
		if (line[i] === "\\" && i + 1 < line.length) {
			out += line.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (line[i] !== "`") {
			out += line[i];
			i += 1;
			continue;
		}
		let k = 0;
		while (line[i + k] === "`") k += 1;
		let close = -1;
		for (let j = i + k; j < line.length; ) {
			if (line[j] !== "`") {
				j += 1;
				continue;
			}
			let run = 0;
			while (line[j + run] === "`") run += 1;
			if (run === k) {
				close = j;
				break;
			}
			j += run;
		}
		if (close >= 0) {
			i = close + k;
		} else {
			out += line.slice(i, i + k);
			i += k;
		}
	}
	return out;
}

function hasRawHtmlTag(text: string): boolean {
	return text.split("\n").some((line) => RAW_HTML_TAG_RE.test(stripInlineCodeSpansOnLine(line)));
}

function isUnsafeLinkTarget(rawTarget: string): boolean {
	let current = rawTarget.trim();
	for (let round = 0; round < MAX_URL_DECODE_ROUNDS; round += 1) {
		if (current.includes("\\") || HTML_ENTITY_RE.test(current) || INVALID_PERCENT_RE.test(current)) {
			return true;
		}
		const compact = current.replaceAll(/\s+/gu, "");
		const pathPart = current.split(/[?#]/u)[0] ?? "";
		if (
			DANGEROUS_SCHEME_RE.test(compact) ||
			ABSOLUTE_OR_DRIVE_RE.test(pathPart) ||
			pathPart.split(/[/\\]/u).some((seg) => seg === "..")
		) {
			return true;
		}
		let next: string;
		try {
			next = decodeURIComponent(current);
		} catch {
			return true;
		}
		if (next === current) return false;
		current = next;
	}
	return true;
}

function extractInlineLinkTargets(text: string): string[] {
	const targets: string[] = [];
	for (let i = 0; i < text.length - 1; i += 1) {
		if (text[i] !== "]" || text[i + 1] !== "(") continue;
		let pos = i + 2;
		while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
		if (pos >= text.length) break;
		if (text[pos] === "<") {
			let end = pos + 1;
			while (end < text.length && text[end] !== ">" && text[end] !== "\n") {
				end += text[end] === "\\" && end + 1 < text.length ? 2 : 1;
			}
			if (end < text.length && text[end] === ">" && end > pos + 1) {
				targets.push(text.slice(pos + 1, end));
			}
			continue;
		}
		const start = pos;
		let depth = 0;
		while (pos < text.length) {
			const ch = text[pos];
			if (ch === "\\" && pos + 1 < text.length) {
				pos += 2;
				continue;
			}
			if (ch === "(") depth += 1;
			else if (ch === ")") {
				if (depth === 0) break;
				depth -= 1;
			} else if (/\s/u.test(ch)) break;
			pos += 1;
		}
		if (pos > start) targets.push(text.slice(start, pos));
	}
	return targets;
}

function hasUnsafeMarkdownLink(text: string): boolean {
	if (AUTOLINK_SCHEME_RE.test(text)) return true;
	for (const target of extractInlineLinkTargets(text)) {
		if (isUnsafeLinkTarget(target)) return true;
	}
	MD_REF_LINK_RE.lastIndex = 0;
	for (const match of text.matchAll(MD_REF_LINK_RE)) {
		const target = match[1] ?? match[2] ?? "";
		if (target && isUnsafeLinkTarget(target)) return true;
	}
	return false;
}

function validatePreviewSlug(rawSlug: unknown, errors: string[]): string {
	if (
		typeof rawSlug !== "string" ||
		rawSlug !== rawSlug.trim() ||
		hasControlChars(rawSlug, { includeLineSeparators: true }) ||
		!isValidSlug(rawSlug) ||
		rawSlug.endsWith(".") ||
		WINDOWS_RESERVED_SLUG_RE.test(rawSlug)
	) {
		errors.push(`Invalid skill slug: ${String(rawSlug)}`);
		return typeof rawSlug === "string" ? rawSlug.trim() : "";
	}
	return rawSlug;
}

function appendOptionalCapsule(raw: unknown, bodyLines: string[], errors: string[]): void {
	if (raw === undefined) return;
	if (typeof raw !== "string" || !SHA256_HEX_RE.test(raw)) {
		errors.push("capsuleSha256 must be a 64-character lowercase SHA-256 hex digest");
		return;
	}
	bodyLines.push("", "## Provenance", `- Replay-verified capsule: \`${raw}\``, "- Review verdict: `pass`");
}

function buildNormalizedDraft(input: unknown) {
	const errors: string[] = [];
	const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
	const slug = validatePreviewSlug(rec.slug, errors);
	const rawDesc = typeof rec.description === "string" ? rec.description : "";
	if (typeof rec.description !== "string") errors.push("Skill description must be a string");
	else if (hasControlChars(rawDesc, TEXT_CONTROL_OPTS)) {
		errors.push("Skill description contains control chars");
	}
	const description = cleanSingleLine(rawDesc);
	if (!description) errors.push("Skill description must be non-empty");
	else if (description.length > MAX_DISTILLED_DESCRIPTION_CHARS) {
		errors.push(`Skill description is ${description.length} chars (max ${MAX_DISTILLED_DESCRIPTION_CHARS})`);
	}
	const steps = parseTextList(rec.steps, "steps", errors);
	if (steps.length === 0 || steps.length > 15) {
		errors.push("Skill distillation requires between 1 and 15 verified steps");
	}
	const deps = parseTextList(rec.environmentDeps, "environmentDeps", errors);
	const qc = parseTextList(rec.qcAssertions, "qcAssertions", errors);
	const bodyLines = [`# ${slug}`, "", "## Steps", ...steps.map((step, i) => `${i + 1}. ${step}`)];
	if (deps.length > 0) bodyLines.push("", "## Environment", ...deps.map((dep) => `- ${dep}`));
	if (qc.length > 0) bodyLines.push("", "## QC Assertions", ...qc.map((item) => `- ${item}`));
	appendOptionalCapsule(rec.capsuleSha256, bodyLines, errors);
	bodyLines.push("");
	const body = bodyLines.join("\n");
	const bodyBytes = Buffer.byteLength(body, "utf8");
	if (bodyBytes > MAX_DISTILLED_BODY_BYTES) {
		errors.push(
			`Distilled SKILL.md body is ${bodyBytes} bytes (max ${MAX_DISTILLED_BODY_BYTES}); keep steps compact`,
		);
	}
	if (hasRawHtmlTag(description) || hasRawHtmlTag(body)) {
		errors.push("Distilled skill must not contain raw HTML tags");
	}
	if (
		hasUnsafeMarkdownLink(description) ||
		hasUnsafeMarkdownLink(body) ||
		[...steps, ...deps, ...qc].some(hasUnsafeMarkdownLink)
	) {
		errors.push("Distilled skill must not contain unsafe URI schemes or path-traversal links");
	}
	const frontmatter = ["---", `name: ${slug}`, `description: ${JSON.stringify(description)}`, "---", ""].join(
		"\n",
	);
	return {
		slug,
		markdown: `${frontmatter}${body}`,
		descriptionLength: description.length,
		bodyBytes,
		errors,
	};
}

/** Render a compact, structured SOP `SKILL.md` with frontmatter `description` <= 350 chars. */
export function renderDistilledSkillMarkdown(input: DistillSkillPreviewInput): {
	readonly markdown: string;
	readonly descriptionLength: number;
	readonly bodyBytes: number;
} {
	const draft = buildNormalizedDraft(input);
	if (draft.errors.length > 0) {
		throw new Error(draft.errors[0]);
	}
	return {
		markdown: draft.markdown,
		descriptionLength: draft.descriptionLength,
		bodyBytes: draft.bodyBytes,
	};
}

/**
 * Pure read-only preview for a distilled `SKILL.md`: normalizes Markdown, enforces body/description
 * limits, computes exact SHA-256, and runs static + security verification with strictly zero disk writes.
 */
export function previewDistilledSkill(input: DistillSkillPreviewInput): DistillSkillPreviewResult {
	const draft = buildNormalizedDraft(input);
	const sha256 = sha256Text(draft.markdown);
	const checks = verifySkillMarkdownStatic(draft.markdown);
	const securityFindings = scanTextSecurity("SKILL.md", draft.markdown);
	const blockedSecurity = hasBlockingSecurityFindings(securityFindings);
	checks.push({
		id: "skill-security",
		status: blockedSecurity ? "fail" : "pass",
		message: blockedSecurity
			? `Blocked by security scan (${securityFindings.map((f) => f.message).join("; ")})`
			: "Passed static security scan",
	});
	const errors = [...draft.errors];
	for (const check of checks) {
		if (check.status === "fail" && !errors.includes(check.message)) {
			errors.push(check.message);
		}
	}
	return {
		ok: errors.length === 0 && checks.every((c) => c.status !== "fail"),
		slug: draft.slug,
		markdown: draft.markdown,
		sha256,
		descriptionLength: draft.descriptionLength,
		bodyBytes: draft.bodyBytes,
		checks,
		securityFindings,
		errors,
	};
}
