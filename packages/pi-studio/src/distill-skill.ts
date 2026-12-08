import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rm, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { verifyEvidenceCapsuleOnDisk } from "./capsule-verify.js";
import type { VerifyCheckItem } from "./contracts.js";
import { isPathInside, isValidSlug, sha256Text } from "./frontmatter.js";
import { verifySkillStatic } from "./verify-static.js";

async function atomicWriteText(filePath: string, content: string): Promise<void> {
	await writeFileAtomic(filePath, content, { mkdir: true });
}

export const MAX_DISTILLED_DESCRIPTION_CHARS = 350;
export const MAX_DISTILLED_BODY_BYTES = 2048;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

export type DistillReviewVerdict = "pass" | "fail" | "needs-revision";

export interface DistillSkillInput {
	readonly slug: string;
	readonly description: string;
	readonly capsuleSha256: string;
	readonly capsulePath?: string;
	readonly replayVerified: boolean;
	readonly reviewVerdict: DistillReviewVerdict;
	readonly steps: readonly string[];
	readonly environmentDeps?: readonly string[];
	readonly qcAssertions?: readonly string[];
	readonly cwd?: string;
}

export interface DistillSkillApprovalContext {
	readonly hasUI: boolean;
	readonly confirm?: (title: string, message: string) => Promise<boolean>;
}

export interface DistillSkillOptions {
	readonly confirm?: (title: string, message: string) => Promise<boolean>;
	readonly now?: () => string;
}

export interface DistillSkillDetails {
	readonly v: 1;
	readonly distilled: boolean;
	readonly slug: string;
	readonly skillDir: string;
	readonly skillPath: string;
	readonly metadataPath: string;
	readonly capsuleSha256: string;
	readonly skillSha256: string;
	readonly descriptionLength: number;
	readonly verificationOk: boolean;
	readonly checks: readonly VerifyCheckItem[];
}

function cleanSingleLine(value: string): string {
	return value.replaceAll(/\s+/gu, " ").trim();
}

function yamlQuoted(value: string): string {
	return JSON.stringify(value);
}

/**
 * Hard pre-condition gate preventing blind self-generated skills from unverified trajectories.
 * Requires a 64-hex `capsuleSha256`, `replayVerified === true`, `reviewVerdict === "pass"`,
 * and a real matching `pi-evidence` capsule file on disk inside the workspace.
 */
export async function assertVerifiedTrajectory(
	input: Pick<
		DistillSkillInput,
		"capsuleSha256" | "capsulePath" | "replayVerified" | "reviewVerdict" | "cwd"
	>,
): Promise<string> {
	if (typeof input.capsuleSha256 !== "string" || !SHA256_HEX_RE.test(input.capsuleSha256.trim())) {
		throw new Error(
			"studio_distill_skill rejected: capsuleSha256 must be a valid 64-character lowercase SHA-256 hex digest",
		);
	}
	if (input.replayVerified !== true) {
		throw new Error(
			"studio_distill_skill rejected: trajectory must have replayVerified === true before distilling a skill",
		);
	}
	if (input.reviewVerdict !== "pass") {
		throw new Error(
			`studio_distill_skill rejected: reviewVerdict must be "pass" (got "${String(input.reviewVerdict)}")`,
		);
	}
	return verifyEvidenceCapsuleOnDisk({
		workspaceRoot: resolve(input.cwd ?? process.cwd()),
		capsuleSha256: input.capsuleSha256.trim(),
		capsulePath: input.capsulePath,
	});
}

/** Render a compact, structured SOP `SKILL.md` with frontmatter `description` <= 350 chars. */
export function renderDistilledSkillMarkdown(input: DistillSkillInput): {
	readonly markdown: string;
	readonly descriptionLength: number;
	readonly bodyBytes: number;
} {
	const slug = input.slug.trim();
	if (!isValidSlug(slug)) {
		throw new Error(`Invalid skill slug: ${input.slug}`);
	}
	const description = cleanSingleLine(input.description);
	if (!description) {
		throw new Error("Skill description must be non-empty");
	}
	if (description.length > MAX_DISTILLED_DESCRIPTION_CHARS) {
		throw new Error(
			`Skill description is ${description.length} chars (max ${MAX_DISTILLED_DESCRIPTION_CHARS})`,
		);
	}
	const steps = input.steps.map(cleanSingleLine).filter(Boolean);
	if (steps.length === 0 || steps.length > 15) {
		throw new Error("Skill distillation requires between 1 and 15 verified steps");
	}
	const deps = (input.environmentDeps ?? []).map(cleanSingleLine).filter(Boolean);
	const qc = (input.qcAssertions ?? []).map(cleanSingleLine).filter(Boolean);

	const bodyLines = [`# ${slug}`, "", "## Steps", ...steps.map((step, i) => `${i + 1}. ${step}`)];
	if (deps.length > 0) {
		bodyLines.push("", "## Environment", ...deps.map((dep) => `- ${dep}`));
	}
	if (qc.length > 0) {
		bodyLines.push("", "## QC Assertions", ...qc.map((item) => `- ${item}`));
	}
	bodyLines.push(
		"",
		"## Provenance",
		`- Replay-verified capsule: \`${input.capsuleSha256.trim()}\``,
		"- Review verdict: `pass`",
		"",
	);
	const body = bodyLines.join("\n");
	const bodyBytes = Buffer.byteLength(body, "utf8");
	if (bodyBytes > MAX_DISTILLED_BODY_BYTES) {
		throw new Error(
			`Distilled SKILL.md body is ${bodyBytes} bytes (max ${MAX_DISTILLED_BODY_BYTES}); keep steps compact`,
		);
	}
	const frontmatter = ["---", `name: ${slug}`, `description: ${yamlQuoted(description)}`, "---", ""].join(
		"\n",
	);
	return {
		markdown: `${frontmatter}${body}`,
		descriptionLength: description.length,
		bodyBytes,
	};
}

/** Static verification wrapper for a distilled skill directory. */
export async function verifySkillDirectory(skillDir: string): Promise<{
	readonly ok: boolean;
	readonly checks: readonly VerifyCheckItem[];
}> {
	const checks = await verifySkillStatic(skillDir);
	const ok = checks.every((c) => c.status !== "fail");
	return { ok, checks };
}

async function confirmDistillation(
	slug: string,
	skillPath: string,
	capsuleSha256: string,
	approval: DistillSkillApprovalContext,
	options: DistillSkillOptions,
): Promise<void> {
	const title = `Distill verified skill "${slug}"?`;
	const message = [
		`Write compact SOP skill to: ${skillPath}`,
		`Verified capsule SHA-256: ${capsuleSha256}`,
		"Only replay-verified trajectories with review verdict 'pass' are eligible.",
	].join("\n");

	if (options.confirm) {
		const ok = await options.confirm(title, message);
		if (!ok) throw new Error("Skill distillation cancelled by user");
		return;
	}
	if (approval.hasUI && approval.confirm) {
		const ok = await approval.confirm(title, message);
		if (!ok) throw new Error("Skill distillation cancelled by user");
		return;
	}
	throw new Error("Explicit user confirmation is required before writing a distilled skill to disk");
}

async function assertNoSymlinkPath(
	canonicalWorkspace: string,
	segments: readonly string[],
): Promise<boolean> {
	let cursor = canonicalWorkspace;
	let existed = true;
	for (let i = 0; i < segments.length; i += 1) {
		cursor = join(cursor, segments[i] as string);
		try {
			const info = await lstat(cursor);
			if (info.isSymbolicLink()) {
				throw new Error(`Refusing to write distilled skill through symlink: ${cursor}`);
			}
			const real = await realpath(cursor);
			if (!isPathInside(canonicalWorkspace, real)) {
				throw new Error(`Refusing to write distilled skill outside workspace: ${cursor}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				existed = false;
				break;
			}
			throw error;
		}
	}
	return existed;
}

async function resolveDistillTargets(workspaceRoot: string, slug: string) {
	const canonicalWorkspace = await realpath(workspaceRoot);
	const legacyPiSkillPath = resolve(workspaceRoot, ".pi", "skills", slug, "SKILL.md");
	if (existsSync(legacyPiSkillPath)) {
		throw new Error(
			`studio_distill_skill rejected: duplicate skill "${slug}" already exists at ${legacyPiSkillPath}`,
		);
	}
	const skillsRoot = resolve(workspaceRoot, ".agents", "skills");
	const skillDir = resolve(skillsRoot, slug);
	if (!isPathInside(skillsRoot, skillDir)) {
		throw new Error(`Refusing to write distilled skill outside ${skillsRoot}`);
	}
	const skillDirExisted = await assertNoSymlinkPath(canonicalWorkspace, [".agents", "skills", slug]);
	await assertNoSymlinkPath(canonicalWorkspace, [".agents", "skills", slug, "SKILL.md"]);
	await assertNoSymlinkPath(canonicalWorkspace, [".agents", "skills", slug, "distill-meta.json"]);
	return {
		canonicalWorkspace,
		skillDir,
		skillDirExisted,
		skillPath: join(skillDir, "SKILL.md"),
		metadataPath: join(skillDir, "distill-meta.json"),
	};
}

async function readExistingText(filePath: string): Promise<string | undefined> {
	try {
		return await readFile(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

async function restoreOrUnlink(filePath: string, previous: string | undefined): Promise<void> {
	if (previous !== undefined) {
		await atomicWriteText(filePath, previous).catch(() => undefined);
		return;
	}
	await unlink(filePath).catch(() => undefined);
}

async function rollbackDistilledSkill(
	skillDir: string,
	skillPath: string,
	metadataPath: string,
	skillDirExisted: boolean,
	previous: { readonly skill?: string; readonly metadata?: string },
): Promise<void> {
	if (!skillDirExisted) {
		await rm(skillDir, { recursive: true, force: true }).catch(() => undefined);
		return;
	}
	await restoreOrUnlink(skillPath, previous.skill);
	await restoreOrUnlink(metadataPath, previous.metadata);
}

/**
 * Positive self-evolution flywheel: distill a replay-verified, review-passed analysis trajectory
 * into a compact `.agents/skills/<slug>/SKILL.md` + deterministic `distill-meta.json`, gated by
 * explicit user confirmation and post-write `verifySkillDirectory`.
 */
export async function runStudioDistillSkill(
	input: DistillSkillInput,
	approval: DistillSkillApprovalContext,
	options: DistillSkillOptions = {},
): Promise<DistillSkillDetails> {
	await assertVerifiedTrajectory(input);
	const rendered = renderDistilledSkillMarkdown(input);
	const slug = input.slug.trim();
	const capsuleSha256 = input.capsuleSha256.trim();
	const workspaceRoot = resolve(input.cwd ?? process.cwd());
	const { canonicalWorkspace, skillDir, skillDirExisted, skillPath, metadataPath } =
		await resolveDistillTargets(workspaceRoot, slug);

	await confirmDistillation(slug, skillPath, capsuleSha256, approval, options);

	const skillSha256 = sha256Text(rendered.markdown);
	const distilledAt = (options.now ?? (() => new Date().toISOString()))();
	const metadata = {
		v: 1,
		slug,
		capsuleSha256,
		replayVerified: true,
		reviewVerdict: "pass" as const,
		skillSha256,
		descriptionLength: rendered.descriptionLength,
		bodyBytes: rendered.bodyBytes,
		environmentDeps: [...(input.environmentDeps ?? [])],
		qcAssertions: [...(input.qcAssertions ?? [])],
		distilledAt,
	};

	const previous = skillDirExisted
		? {
				skill: await readExistingText(skillPath),
				metadata: await readExistingText(metadataPath),
			}
		: {};

	await mkdir(skillDir, { recursive: true });
	await assertNoSymlinkPath(canonicalWorkspace, [".agents", "skills", slug]);
	let verified: Awaited<ReturnType<typeof verifySkillDirectory>>;
	try {
		await atomicWriteText(skillPath, rendered.markdown);
		await atomicWriteText(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
		verified = await verifySkillDirectory(skillDir);
	} catch (error) {
		await rollbackDistilledSkill(skillDir, skillPath, metadataPath, skillDirExisted, previous);
		throw error;
	}
	if (!verified.ok) {
		await rollbackDistilledSkill(skillDir, skillPath, metadataPath, skillDirExisted, previous);
		const failed = verified.checks
			.filter((c) => c.status === "fail")
			.map((c) => `${c.id}: ${c.message}`)
			.join("; ");
		throw new Error(`Distilled skill failed static verification: ${failed}`);
	}

	return {
		v: 1,
		distilled: true,
		slug,
		skillDir,
		skillPath,
		metadataPath,
		capsuleSha256,
		skillSha256,
		descriptionLength: rendered.descriptionLength,
		verificationOk: verified.ok,
		checks: verified.checks,
	};
}

export function formatDistillSummary(details: DistillSkillDetails): string {
	return [
		`Distilled verified skill "${details.slug}" to ${details.skillPath}`,
		`Capsule SHA-256: ${details.capsuleSha256}`,
		`Skill SHA-256: ${details.skillSha256} (description ${details.descriptionLength}/${MAX_DISTILLED_DESCRIPTION_CHARS} chars)`,
		`Static verification: ${details.verificationOk ? "PASS" : "FAIL"} (${details.checks.length} checks)`,
	].join("\n");
}
