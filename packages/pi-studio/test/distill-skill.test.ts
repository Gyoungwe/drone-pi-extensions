import { lstat, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	MAX_DISTILLED_DESCRIPTION_CHARS,
	runStudioDistillSkill,
	verifySkillDirectory,
} from "../src/distill-skill.js";
import piStudioReadOnly from "../src/index.readonly.js";
import { makeStudioDistillSkillTool } from "../src/tools-write.js";

const VALID_SHA = "a".repeat(64);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	await mkdir("/tmp/T814c", { recursive: true });
	const dir = await mkdtemp(join("/tmp/T814c", prefix));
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
	const confirm = vi.fn(async () => true);

	await expect(
		runStudioDistillSkill(
			{
				slug: "failed-review",
				description: "Valid description",
				capsuleSha256: VALID_SHA,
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
				capsuleSha256: VALID_SHA,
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

	// Denied by user
	await expect(
		runStudioDistillSkill(
			{
				slug: "scrna-qc-sop",
				description: "Compact scRNA-seq QC and doublet filtering SOP.",
				capsuleSha256: VALID_SHA,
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
			capsuleSha256: VALID_SHA,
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
	expect(skillText).toContain(VALID_SHA);
	const meta = JSON.parse(await readFile(res.details.metadataPath, "utf8"));
	expect(meta.v).toBe(1);
	expect(meta.replayVerified).toBe(true);
	expect(meta.reviewVerdict).toBe("pass");

	const recheck = await verifySkillDirectory(res.details.skillDir);
	expect(recheck.ok).toBe(true);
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
	const exists = (p: string) =>
		lstat(p).then(
			() => true,
			() => false,
		);

	// Symlink escape under .agents/skills
	await mkdir(join(cwd, ".agents"), { recursive: true });
	await symlink(outside, join(cwd, ".agents", "skills"));
	await expect(
		runStudioDistillSkill(
			{
				slug: "escaped-sop",
				description: "Clean description",
				capsuleSha256: VALID_SHA,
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
	await expect(
		runStudioDistillSkill(
			{
				slug: "broken-ref-sop",
				description: "Line1\nname: injected",
				capsuleSha256: VALID_SHA,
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
				capsuleSha256: VALID_SHA,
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
