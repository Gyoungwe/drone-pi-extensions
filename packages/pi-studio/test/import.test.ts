import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runStudioImport } from "../src/import.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeMockSkillFetch(skillText: string): { fetchImpl: typeof fetch; calls: string[] } {
	const calls: string[] = [];
	const fetchImpl: typeof fetch = async (input) => {
		const url = String(input);
		calls.push(url);
		if (url.endsWith("/skills/demo-skill/SKILL.md")) return new Response("Not Found", { status: 404 });
		return new Response(skillText, { status: 200 });
	};
	return { fetchImpl, calls };
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("studio_import skill", () => {
	it("previews owner/repo@skill with fallback URL and enforces fail-closed gates", async () => {
		const root = await makeTempDir("pi-studio-import-skill-");
		const cwd = join(root, "workspace");
		const agentDir = join(root, "agent");
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });

		const skillText = "---\nname: demo-skill\ndescription: Demo imported skill\n---\n# Demo\nStep 1.\n";
		const { fetchImpl, calls } = makeMockSkillFetch(skillText);

		const preview = await runStudioImport(
			{ mode: "preview", sourceKind: "skill", source: "acme/repo@demo-skill", scope: "project", cwd },
			{ hasUI: false },
			{ agentDir, fetchImpl },
		);
		expect(preview.applied).toBe(false);
		expect(preview.resolvedSource).toBe(
			"https://raw.githubusercontent.com/acme/repo/HEAD/demo-skill/SKILL.md",
		);
		expect(calls).toHaveLength(2);
		expect(existsSync(preview.targetPath)).toBe(false);

		const noSha = await runStudioImport(
			{ mode: "apply", sourceKind: "skill", source: "acme/repo@demo-skill", scope: "project", cwd },
			{ hasUI: true, confirm: async () => true },
			{ agentDir, fetchImpl },
		);
		expect(noSha.applied).toBe(false);

		const badSha = await runStudioImport(
			{
				mode: "apply",
				sourceKind: "skill",
				source: "acme/repo@demo-skill",
				scope: "project",
				cwd,
				expectedSha256: "0".repeat(64),
			},
			{ hasUI: true, confirm: async () => true },
			{ agentDir, fetchImpl },
		);
		expect(badSha.applied).toBe(false);

		const noUi = await runStudioImport(
			{
				mode: "apply",
				sourceKind: "skill",
				source: "acme/repo@demo-skill",
				scope: "project",
				cwd,
				expectedSha256: preview.sha256,
			},
			{ hasUI: false },
			{ agentDir, fetchImpl },
		);
		expect(noUi.applied).toBe(false);
	});
});

describe("studio_import skill apply", () => {
	it("applies skill only when SHA matches and user confirms", async () => {
		const root = await makeTempDir("pi-studio-import-apply-");
		const cwd = join(root, "workspace");
		const agentDir = join(root, "agent");
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });

		const skillText = "---\nname: demo-skill\ndescription: Demo imported skill\n---\n# Demo\nStep 1.\n";
		const { fetchImpl } = makeMockSkillFetch(skillText);
		const preview = await runStudioImport(
			{ mode: "preview", sourceKind: "skill", source: "acme/repo@demo-skill", scope: "project", cwd },
			{ hasUI: false },
			{ agentDir, fetchImpl },
		);

		const declined = await runStudioImport(
			{
				mode: "apply",
				sourceKind: "skill",
				source: "acme/repo@demo-skill",
				scope: "project",
				cwd,
				expectedSha256: preview.sha256,
			},
			{ hasUI: true, confirm: async () => false },
			{ agentDir, fetchImpl },
		);
		expect(declined.applied).toBe(false);
		expect(existsSync(preview.targetPath)).toBe(false);

		const applied = await runStudioImport(
			{
				mode: "apply",
				sourceKind: "skill",
				source: "acme/repo@demo-skill",
				scope: "project",
				cwd,
				expectedSha256: preview.sha256,
			},
			{ hasUI: true, confirm: async () => true },
			{ agentDir, fetchImpl },
		);
		expect(applied.applied).toBe(true);
		expect(await readFile(applied.targetPath, "utf8")).toBe(skillText);
	});
});

describe("studio_import script-wrapper", () => {
	it("generates safe execFile wrapper, blocks path traversal, and applies with host token", async () => {
		const root = await makeTempDir("pi-studio-import-script-");
		const cwd = join(root, "workspace");
		await mkdir(join(cwd, "scripts"), { recursive: true });
		const scriptFile = join(cwd, "scripts", "analyze_counts.py");
		const originalScript = "#!/usr/bin/env python3\n# Normalize count matrix and output TSV\nprint('ok')\n";
		await writeFile(scriptFile, originalScript);

		const preview = await runStudioImport(
			{ mode: "preview", sourceKind: "script-wrapper", source: "scripts/analyze_counts.py", cwd },
			{ hasUI: false },
		);
		expect(preview.applied).toBe(false);
		expect(preview.targetPath).toBe(join(cwd, ".pi", "extensions", "analyze-counts.ts"));
		expect(preview.preview).toContain("execFile");
		expect(preview.preview).toContain("shell: false");
		expect(preview.preview).not.toContain("shell: true");
		expect(await readFile(scriptFile, "utf8")).toBe(originalScript);

		await expect(
			runStudioImport(
				{ mode: "preview", sourceKind: "script-wrapper", source: "../../etc/passwd.sh", cwd },
				{ hasUI: false },
			),
		).rejects.toThrow(/escapes workspace cwd/u);

		const applied = await runStudioImport(
			{
				mode: "apply",
				sourceKind: "script-wrapper",
				source: "scripts/analyze_counts.py",
				cwd,
				expectedSha256: preview.sha256,
				approvalToken: "test-token-123",
			},
			{ hasUI: false },
			{ approveToken: "test-token-123" },
		);
		expect(applied.applied).toBe(true);
		expect(existsSync(applied.targetPath)).toBe(true);
	});
});
