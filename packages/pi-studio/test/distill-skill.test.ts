import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runStudioCheck } from "../src/check.js";
import {
	assertVerifiedTrajectory,
	MAX_DISTILLED_DESCRIPTION_CHARS,
	runStudioDistillSkill,
	verifySkillDirectory,
} from "../src/distill-skill.js";
import { sha256Text } from "../src/frontmatter.js";
import piStudioReadOnly from "../src/index.readonly.js";
import { makeStudioDistillSkillTool } from "../src/tools-write.js";

const VALID_SHA = "a".repeat(64);
const tempDirs: string[] = [];

async function seedValidCapsule(
	cwd: string,
	relDir = "runs/run-1",
): Promise<{ path: string; sha256: string }> {
	const dir = join(cwd, relDir);
	await mkdir(dir, { recursive: true });
	const artifactContent = Buffer.from("gene\tlog2fc\nTP53\t2.1\n", "utf8");
	const artifactSha = sha256Text(artifactContent);
	const payload = JSON.stringify({
		format: "drone-evidence-capsule",
		version: 1,
		checkpoint: {
			schemaVersion: 1,
			id: "b".repeat(64),
			createdAt: "2026-12-08T00:00:00.000Z",
			analysis: {
				version: 1,
				id: "run-1",
				question: "Compare treated vs control",
				assay: "bulk-rnaseq",
				mode: "inferential",
			},
			files: [
				{
					kind: "result",
					artifact: {
						path: "results.tsv",
						bytes: artifactContent.length,
						sha256: artifactSha,
					},
				},
			],
		},
		blobs: {
			[artifactSha]: artifactContent.toString("base64"),
		},
	});
	const filePath = join(dir, "evidence-capsule.json");
	await writeFile(filePath, payload, "utf8");
	return { path: filePath, sha256: sha256Text(payload) };
}

async function makeTempDir(prefix: string): Promise<string> {
	const base = join(tmpdir(), "T814c");
	await mkdir(base, { recursive: true });
	const dir = await mkdtemp(join(base, prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

it("T814c: rejects unverified, non-passing, or invalid-hash trajectories fail-closed", async () => {
	const cwd = await makeTempDir("reject-");
	const confirm = vi.fn(async () => true);

	await expect(
		runStudioDistillSkill(
			{
				slug: "bad-hash",
				description: "Valid description",
				capsuleSha256: "not-a-sha256",
				replayVerified: true,
				reviewVerdict: "pass",
				steps: ["Step 1"],
				cwd,
			},
			{ hasUI: true, confirm },
		),
	).rejects.toThrow(/capsuleSha256/iu);

	await expect(
		runStudioDistillSkill(
			{
				slug: "unverified",
				description: "Valid description",
				capsuleSha256: VALID_SHA,
				replayVerified: false,
				reviewVerdict: "pass",
				steps: ["Step 1"],
				cwd,
			},
			{ hasUI: true, confirm },
		),
	).rejects.toThrow(/replayVerified/iu);
	expect(confirm).not.toHaveBeenCalled();
});

it("rejects failed review verdict and >350-char descriptions fail-closed", async () => {
	const cwd = await makeTempDir("reject2-");
	const capsule = await seedValidCapsule(cwd);
	const confirm = vi.fn(async () => true);

	await expect(
		runStudioDistillSkill(
			{
				slug: "failed-review",
				description: "Valid description",
				capsuleSha256: capsule.sha256,
				replayVerified: true,
				reviewVerdict: "needs-revision",
				steps: ["Step 1"],
				cwd,
			},
			{ hasUI: true, confirm },
		),
	).rejects.toThrow(/reviewVerdict/iu);

	await expect(
		runStudioDistillSkill(
			{
				slug: "too-long",
				description: "x".repeat(MAX_DISTILLED_DESCRIPTION_CHARS + 1),
				capsuleSha256: capsule.sha256,
				replayVerified: true,
				reviewVerdict: "pass",
				steps: ["Step 1"],
				cwd,
			},
			{ hasUI: true, confirm },
		),
	).rejects.toThrow(/350/u);

	expect(confirm).not.toHaveBeenCalled();
});

it("requires explicit user confirmation and writes statically verified SKILL.md", async () => {
	const cwd = await makeTempDir("ok-");
	const capsule = await seedValidCapsule(cwd);

	// Denied by user
	await expect(
		runStudioDistillSkill(
			{
				slug: "scrna-qc-sop",
				description: "Compact scRNA-seq QC and doublet filtering SOP.",
				capsuleSha256: capsule.sha256,
				replayVerified: true,
				reviewVerdict: "pass",
				steps: ["Filter cells with mito_pct >= 20%", "Run Scrublet doublet scoring"],
				cwd,
			},
			{ hasUI: true, confirm: async () => false },
		),
	).rejects.toThrow(/cancelled by user/iu);

	// Approved via tool
	const confirm = vi.fn(async () => true);
	const tool = makeStudioDistillSkillTool({ confirm, now: () => "2026-12-06T00:00:00.000Z" });
	const res = await tool.execute(
		"distill-1",
		{
			slug: "scrna-qc-sop",
			description: "Compact scRNA-seq QC, doublet filtering, and donor pseudobulk SOP.",
			capsuleSha256: capsule.sha256,
			replayVerified: true,
			reviewVerdict: "pass",
			steps: [
				"Filter cells with >20% mitochondrial reads or <200 genes.",
				"Run Scrublet per donor library and remove predicted doublets.",
				"Aggregate counts to donor-level pseudobulk before DESeq2.",
			],
			environmentDeps: ["python=3.11", "scanpy>=1.10", "scrublet"],
			qcAssertions: ["median_genes_per_cell >= 500", "doublet_rate < 0.08"],
		},
		undefined,
		undefined,
		{ cwd, hasUI: false, ui: { confirm } } as never,
	);

	expect(confirm).toHaveBeenCalledTimes(1);
	expect(res.details.v).toBe(1);
	expect(res.details.distilled).toBe(true);
	expect(res.details.verificationOk).toBe(true);
	expect(res.details.descriptionLength).toBeLessThanOrEqual(350);
	expect(res.details.skillPath).toBe(join(cwd, ".agents", "skills", "scrna-qc-sop", "SKILL.md"));

	const skillText = await readFile(res.details.skillPath, "utf8");
	expect(skillText).toContain("name: scrna-qc-sop");
	expect(skillText).toContain(capsule.sha256);
	const meta = JSON.parse(await readFile(res.details.metadataPath, "utf8"));
	expect(meta.v).toBe(1);
	expect(meta.replayVerified).toBe(true);
	expect(meta.reviewVerdict).toBe("pass");

	const recheck = await verifySkillDirectory(res.details.skillDir);
	expect(recheck.ok).toBe(true);

	// P1-8: studio_check discovers skills distilled into .agents/skills/
	const checkRes = await runStudioCheck(
		{ query: "scRNA-seq QC doublet filtering", cwd },
		{ agentDir: join(cwd, "empty-agent"), manifestDir: join(cwd, "no-manifests") },
	);
	expect(checkRes.recommendedCarrier).toBe("existing");
	expect(checkRes.installedMatches.some((m) => m.kind === "skill" && m.name === "scrna-qc-sop")).toBe(true);
});

it("keeps studio_distill_skill out of the read-only entry", () => {
	const names: string[] = [];
	piStudioReadOnly({
		events: { emit: () => undefined, on: () => () => undefined },
		registerTool: (tool: { name: string }) => {
			names.push(tool.name);
		},
	} as never);
	expect(names).not.toContain("studio_distill_skill");
	expect(names.sort()).toEqual(["studio_check", "studio_verify"]);
});

it("T814c security: blocks symlinks, rolls back failed static verification with zero residue, and enforces trust", async () => {
	const cwd = await makeTempDir("sec-cwd-");
	const outside = await makeTempDir("sec-out-");
	const capsule = await seedValidCapsule(cwd);
	const exists = (p: string) =>
		lstat(p).then(
			() => true,
			() => false,
		);

	// Symlink escape under .agents/skills
	await mkdir(join(cwd, ".agents"), { recursive: true });
	await symlink(outside, join(cwd, ".agents", "skills"), process.platform === "win32" ? "junction" : "dir");
	await expect(
		runStudioDistillSkill(
			{
				slug: "escaped-sop",
				description: "Clean description",
				capsuleSha256: capsule.sha256,
				replayVerified: true,
				reviewVerdict: "pass",
				steps: ["Step 1"],
				cwd,
			},
			{ hasUI: true, confirm: async () => true },
		),
	).rejects.toThrow(/symlink/iu);
	expect(await exists(join(outside, "escaped-sop"))).toBe(false);

	// Static verification failure must leave zero files behind
	const cleanCwd = await makeTempDir("sec-clean-");
	const cleanCapsule = await seedValidCapsule(cleanCwd);
	await expect(
		runStudioDistillSkill(
			{
				slug: "broken-ref-sop",
				description: "Line1\nname: injected",
				capsuleSha256: cleanCapsule.sha256,
				replayVerified: true,
				reviewVerdict: "pass",
				steps: ["Run `scripts/does-not-exist.py` on counts."],
				cwd: cleanCwd,
			},
			{ hasUI: true, confirm: async () => true },
		),
	).rejects.toThrow(/failed static verification/iu);
	expect(await exists(join(cleanCwd, ".agents", "skills", "broken-ref-sop"))).toBe(false);

	// Untrusted workspace blocked by tool
	const tool = makeStudioDistillSkillTool({ confirm: async () => true });
	await expect(
		tool.execute(
			"untrusted-distill",
			{
				slug: "untrusted-sop",
				description: "Valid description",
				capsuleSha256: cleanCapsule.sha256,
				replayVerified: true,
				reviewVerdict: "pass",
				steps: ["Step 1"],
			},
			undefined,
			undefined,
			{
				cwd: cleanCwd,
				hasUI: false,
				ui: { confirm: async () => true },
				isProjectTrusted: () => false,
			} as never,
		),
	).rejects.toThrow(/trust this project/iu);
});

it("P1-8: assertVerifiedTrajectory rejects forged hashes without on-disk capsule, blocks traversal, and passes for real capsule", async () => {
	const cwd = await makeTempDir("p1-8-capsule-");
	const outside = await makeTempDir("p1-8-outside-");

	// Forged 64-hex hash with no capsule on disk must fail
	await expect(
		assertVerifiedTrajectory({
			capsuleSha256: VALID_SHA,
			replayVerified: true,
			reviewVerdict: "pass",
			cwd,
		}),
	).rejects.toThrow(/not found on disk/iu);

	// Real capsule placed outside workspace must be rejected via path traversal
	const outsideCapsule = await seedValidCapsule(outside, "ext");
	await expect(
		assertVerifiedTrajectory({
			capsuleSha256: outsideCapsule.sha256,
			capsulePath: outsideCapsule.path,
			replayVerified: true,
			reviewVerdict: "pass",
			cwd,
		}),
	).rejects.toThrow(/escapes workspace/iu);

	// Real capsule inside workspace passes verification
	const realCapsule = await seedValidCapsule(cwd, "runs/exp-42");
	const verifiedPath = await assertVerifiedTrajectory({
		capsuleSha256: realCapsule.sha256,
		replayVerified: true,
		reviewVerdict: "pass",
		cwd,
	});
	expect(verifiedPath.endsWith("evidence-capsule.json")).toBe(true);

	// Bidirectional duplicate check: existing .pi/skills/<slug>/SKILL.md blocks duplicate in .agents/skills/
	await mkdir(join(cwd, ".pi", "skills", "existing-sop"), { recursive: true });
	await writeFile(
		join(cwd, ".pi", "skills", "existing-sop", "SKILL.md"),
		"---\nname: existing-sop\ndescription: Already installed\n---\n# Existing\n",
	);
	await expect(
		runStudioDistillSkill(
			{
				slug: "existing-sop",
				description: "Duplicate attempt",
				capsuleSha256: realCapsule.sha256,
				replayVerified: true,
				reviewVerdict: "pass",
				steps: ["Step 1"],
				cwd,
			},
			{ hasUI: true, confirm: async () => true },
		),
	).rejects.toThrow(/duplicate skill/iu);
});

it("T891: restores SKILL.md and distill-meta.json (or removes new meta) on rollback", async () => {
	const cwd = await makeTempDir("t891-rollback-");
	const capsule = await seedValidCapsule(cwd);
	const ok = { hasUI: true, confirm: async () => true };
	const base = { capsuleSha256: capsule.sha256, replayVerified: true, reviewVerdict: "pass" as const, cwd };
	const first = await runStudioDistillSkill(
		{ ...base, slug: "stable-sop", description: "Original SOP.", steps: ["Run fastqc."] },
		ok,
	);
	const origSkill = await readFile(first.skillPath, "utf8");
	const origMeta = await readFile(first.metadataPath, "utf8");
	await expect(
		runStudioDistillSkill(
			{ ...base, slug: "stable-sop", description: "Broken", steps: ["Run `scripts/missing.py`."] },
			ok,
		),
	).rejects.toThrow(/failed static verification/iu);
	expect(await readFile(first.skillPath, "utf8")).toBe(origSkill);
	expect(await readFile(first.metadataPath, "utf8")).toBe(origMeta);
	const manualDir = join(cwd, ".agents", "skills", "manual-sop");
	await mkdir(manualDir, { recursive: true });
	const manualSkill = '---\nname: manual-sop\ndescription: "Hand SOP."\n---\n# manual-sop\n';
	await writeFile(join(manualDir, "SKILL.md"), manualSkill, "utf8");
	await expect(
		runStudioDistillSkill(
			{ ...base, slug: "manual-sop", description: "Broken", steps: ["Run `scripts/missing.py`."] },
			ok,
		),
	).rejects.toThrow(/failed static verification/iu);
	expect(await readFile(join(manualDir, "SKILL.md"), "utf8")).toBe(manualSkill);
	await expect(readFile(join(manualDir, "distill-meta.json"), "utf8")).rejects.toThrow();
});
