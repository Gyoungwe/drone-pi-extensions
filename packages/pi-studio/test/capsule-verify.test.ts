import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runStudioCheck } from "../src/check.js";
import { assertVerifiedTrajectory } from "../src/distill-skill.js";
import { sha256Text } from "../src/frontmatter.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

it("P1-8 adversarial: rejects forged empty or tampered JSON capsules and bad attestation digests", async () => {
	const cwd = await makeTempDir("p1-8-forged-");
	await mkdir(join(cwd, "forged"), { recursive: true });

	const cases: Array<[string, Record<string, unknown>]> = [
		["empty-capsule.json", { format: "drone-evidence-capsule", version: 1, checkpoint: {}, blobs: {} }],
		[
			"tampered.json",
			{
				format: "drone-evidence-capsule",
				version: 1,
				checkpoint: {
					schemaVersion: 1,
					id: "c".repeat(64),
					createdAt: "2026-12-08T00:00:00.000Z",
					analysis: { version: 1, id: "a1", question: "q", assay: "bulk-rnaseq", mode: "inferential" },
					files: [{ kind: "result", artifact: { path: "r.tsv", bytes: 4, sha256: "d".repeat(64) } }],
				},
				blobs: { ["d".repeat(64)]: Buffer.from("fake").toString("base64") },
			},
		],
		[
			"bad-att.json",
			{
				format: "drone-evidence-attestation",
				schemaVersion: 1,
				audience: "public",
				checkpointId: "e".repeat(64),
				createdAt: "2026-12-08T00:00:00.000Z",
				exportedAt: "2026-12-08T00:00:00.000Z",
				files: [{ sha256: "f".repeat(64), included: false }],
				blobs: {},
				digest: "0".repeat(64),
			},
		],
	];
	for (const [name, obj] of cases) {
		const raw = JSON.stringify(obj);
		await writeFile(join(cwd, "forged", name), raw, "utf8");
		await expect(
			assertVerifiedTrajectory({
				capsuleSha256: sha256Text(raw),
				capsulePath: `forged/${name}`,
				replayVerified: true,
				reviewVerdict: "pass",
				cwd,
			}),
		).rejects.toThrow(/invalid pi-evidence structure/iu);
	}
});

it("P1-8 adversarial: deduplicates symlinked .pi/skills <-> .agents/skills in studio_check", async () => {
	const cwd = await makeTempDir("p1-8-dedup-");
	await mkdir(join(cwd, ".agents", "skills", "dedup-sop"), { recursive: true });
	await writeFile(
		join(cwd, ".agents", "skills", "dedup-sop", "SKILL.md"),
		"---\nname: dedup-sop\ndescription: Deduplication verification skill\n---\n# Dedup\n",
	);
	await mkdir(join(cwd, ".pi"), { recursive: true });
	await symlink(
		join(cwd, ".agents", "skills"),
		join(cwd, ".pi", "skills"),
		process.platform === "win32" ? "junction" : "dir",
	);
	const checkRes = await runStudioCheck(
		{ query: "Deduplication verification", cwd },
		{ agentDir: join(cwd, "no-agent"), manifestDir: join(cwd, "no-manifest") },
	);
	expect(checkRes.installedMatches.filter((m) => m.name === "dedup-sop")).toHaveLength(1);
});
