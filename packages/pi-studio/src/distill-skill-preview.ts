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
const UNSAFE_HTML_RE = /<[A-Za-z][^>]*\bon[a-z]+\s*=|<\s*\/?\s*(?:script|iframe|object|embed|svg)\b/iu;
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data|file)\s*:/iu;
const ABSOLUTE_OR_DRIVE_RE = /^(?:[/\\]|[A-Za-z]:)/u;
const MD_INLINE_LINK_RE = /\]\(\s*(?:<([^>\n]+)>|([^\s)]+))/gu;
const MD_REF_LINK_RE = /^\s*\[[^\]]+\]:\s*(?:<([^>\n]+)>|(\S+))/gmu;
const AUTOLINK_SCHEME_RE = /<\s*(?:javascript|vbscript|data|file)\s*:[^>\n]*>/iu;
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

function isUnsafeLinkTarget(rawTarget: string): boolean {
	let current = rawTarget.trim();
	for (let round = 0; round <= 3; round += 1) {
		const compact = current.replaceAll(/\s+/gu, "");
		if (
			DANGEROUS_SCHEME_RE.test(compact) ||
			ABSOLUTE_OR_DRIVE_RE.test(current) ||
			current.split(/[/\\]/u).some((seg) => seg === "..")
		) {
			return true;
		}
		try {
			const next = decodeURIComponent(current);
			if (next === current) break;
			current = next;
		} catch {
			break;
		}
	}
	return false;
}

function hasUnsafeMarkdownLink(text: string): boolean {
	if (AUTOLINK_SCHEME_RE.test(text)) return true;
	for (const re of [MD_INLINE_LINK_RE, MD_REF_LINK_RE]) {
		re.lastIndex = 0;
		for (const match of text.matchAll(re)) {
			const target = match[1] ?? match[2] ?? "";
			if (target && isUnsafeLinkTarget(target)) return true;
		}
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
	if (UNSAFE_HTML_RE.test(description) || UNSAFE_HTML_RE.test(body)) {
		errors.push("Distilled skill must not contain unsafe inline HTML or event handlers");
	}
	if (hasUnsafeMarkdownLink(description) || hasUnsafeMarkdownLink(body)) {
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
