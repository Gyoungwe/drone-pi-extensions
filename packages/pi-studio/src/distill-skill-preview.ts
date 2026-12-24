import { hasBlockingSecurityFindings, type SecurityFinding, scanTextSecurity } from "./content-scan.js";
import type { VerifyCheckItem } from "./contracts.js";
import { isValidSlug, sha256Text } from "./frontmatter.js";
import { verifySkillMarkdownStatic } from "./verify-static.js";

export const MAX_DISTILLED_DESCRIPTION_CHARS = 350;
export const MAX_DISTILLED_BODY_BYTES = 2048;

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

function buildNormalizedDraft(input: DistillSkillPreviewInput): {
	readonly slug: string;
	readonly markdown: string;
	readonly descriptionLength: number;
	readonly bodyBytes: number;
	readonly errors: string[];
} {
	const errors: string[] = [];
	const slug = input.slug.trim();
	if (!isValidSlug(slug)) errors.push(`Invalid skill slug: ${input.slug}`);
	const description = cleanSingleLine(input.description);
	if (!description) errors.push("Skill description must be non-empty");
	else if (description.length > MAX_DISTILLED_DESCRIPTION_CHARS) {
		errors.push(`Skill description is ${description.length} chars (max ${MAX_DISTILLED_DESCRIPTION_CHARS})`);
	}
	const steps = input.steps.map(cleanSingleLine).filter(Boolean);
	if (steps.length === 0 || steps.length > 15) {
		errors.push("Skill distillation requires between 1 and 15 verified steps");
	}
	const deps = (input.environmentDeps ?? []).map(cleanSingleLine).filter(Boolean);
	const qc = (input.qcAssertions ?? []).map(cleanSingleLine).filter(Boolean);
	const bodyLines = [`# ${slug}`, "", "## Steps", ...steps.map((step, i) => `${i + 1}. ${step}`)];
	if (deps.length > 0) bodyLines.push("", "## Environment", ...deps.map((dep) => `- ${dep}`));
	if (qc.length > 0) bodyLines.push("", "## QC Assertions", ...qc.map((item) => `- ${item}`));
	const capsuleSha = input.capsuleSha256?.trim();
	if (capsuleSha) {
		bodyLines.push(
			"",
			"## Provenance",
			`- Replay-verified capsule: \`${capsuleSha}\``,
			"- Review verdict: `pass`",
		);
	}
	bodyLines.push("");
	const body = bodyLines.join("\n");
	const bodyBytes = Buffer.byteLength(body, "utf8");
	if (bodyBytes > MAX_DISTILLED_BODY_BYTES) {
		errors.push(
			`Distilled SKILL.md body is ${bodyBytes} bytes (max ${MAX_DISTILLED_BODY_BYTES}); keep steps compact`,
		);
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
