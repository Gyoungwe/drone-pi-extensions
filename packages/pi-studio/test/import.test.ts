import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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

describe("studio_import security boundaries", () => {
	it("rejects SSRF hosts, credential URLs, and traversal shorthands before fetching", async () => {
		const root = await makeTempDir("pi-studio-import-ssrf-");
		const cwd = join(root, "workspace");
		await mkdir(cwd, { recursive: true });

		const neverCalledFetch: typeof fetch = async () => {
			throw new Error("fetch must not be called for blocked URL");
		};
		for (const badUrl of [
			"http://example.com/SKILL.md",
			"https://127.0.0.1/SKILL.md",
			"https://localhost:8443/SKILL.md",
			"https://169.254.169.254/latest/meta-data/SKILL.md",
			"https://10.0.0.5/SKILL.md",
			"https://192.168.1.10/SKILL.md",
			"https://[::1]/SKILL.md",
			"https://[::ffff:127.0.0.1]/SKILL.md",
			"https://user:pass@example.com/SKILL.md",
			"https://github.com/owner/repo/blob/main/skills/%2e%2e/secret/SKILL.md",
			"acme/repo@../secret",
			"../repo@demo",
		]) {
			await expect(
				runStudioImport(
					{ mode: "preview", sourceKind: "skill", source: badUrl, cwd },
					{ hasUI: false },
					{ fetchImpl: neverCalledFetch },
				),
			).rejects.toThrow();
		}
	});

	it("blocks non-HTTPS redirects, private DNS rebinding, and streaming >1MB bodies", async () => {
		const root = await makeTempDir("pi-studio-import-redirect-");
		const cwd = join(root, "workspace");
		await mkdir(cwd, { recursive: true });

		const neverCalledFetch: typeof fetch = async () => {
			throw new Error("fetch must not be called");
		};
		const redirectFetch: typeof fetch = async () =>
			new Response(null, { status: 302, headers: { location: "http://169.254.169.254/SKILL.md" } });
		await expect(
			runStudioImport(
				{ mode: "preview", sourceKind: "skill", source: "https://public.example/SKILL.md", cwd },
				{ hasUI: false },
				{ fetchImpl: redirectFetch },
			),
		).rejects.toThrow(/Only https:\/\/ URLs|Refused/u);

		await expect(
			runStudioImport(
				{ mode: "preview", sourceKind: "skill", source: "https://rebind.example/SKILL.md", cwd },
				{ hasUI: false },
				{ fetchImpl: neverCalledFetch, lookupImpl: async () => [{ address: "127.0.0.1" }] },
			),
		).rejects.toThrow(/private\/reserved IP/u);

		const bigStreamFetch: typeof fetch = async () => {
			let sent = 0;
			const chunk = new Uint8Array(256 * 1024).fill(65);
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (sent >= 5) {
						controller.close();
						return;
					}
					sent += 1;
					controller.enqueue(chunk);
				},
			});
			return new Response(stream, { status: 200 });
		};
		await expect(
			runStudioImport(
				{ mode: "preview", sourceKind: "skill", source: "https://public.example/SKILL.md", cwd },
				{ hasUI: false },
				{ fetchImpl: bigStreamFetch },
			),
		).rejects.toThrow(/exceeds 1048576 byte limit/u);
	});
});

describe("studio_import symlink & script-wrapper escaping", () => {
	it.skipIf(process.platform === "win32")(
		"blocks symlink escapes on write targets and script sources",
		async () => {
			const root = await makeTempDir("pi-studio-import-symlink-");
			const cwd = join(root, "workspace");
			const outside = join(root, "outside");
			await mkdir(join(cwd, ".pi"), { recursive: true });
			await mkdir(outside, { recursive: true });
			await symlink(outside, join(cwd, ".pi", "skills"));

			const skillText = "---\nname: demo-skill\ndescription: Demo\n---\nBody\n";
			const { fetchImpl } = makeMockSkillFetch(skillText);
			const preview = await runStudioImport(
				{ mode: "preview", sourceKind: "skill", source: "acme/repo@demo-skill", scope: "project", cwd },
				{ hasUI: false },
				{ fetchImpl },
			);
			await expect(
				runStudioImport(
					{
						mode: "apply",
						sourceKind: "skill",
						source: "acme/repo@demo-skill",
						scope: "project",
						cwd,
						expectedSha256: preview.sha256,
					},
					{ hasUI: true, confirm: async () => true },
					{ fetchImpl },
				),
			).rejects.toThrow(/symlink/u);

			await writeFile(join(outside, "leak.sh"), "# secret\necho leak\n");
			await mkdir(join(cwd, "scripts"), { recursive: true });
			await symlink(join(outside, "leak.sh"), join(cwd, "scripts", "link.sh"));
			await expect(
				runStudioImport(
					{ mode: "preview", sourceKind: "script-wrapper", source: "scripts/link.sh", cwd },
					{ hasUI: false },
				),
			).rejects.toThrow(/escapes workspace cwd/u);
		},
	);

	it.skipIf(process.platform === "win32")(
		"safely escapes quotes, backticks, dollar expressions, and backslashes in script-wrapper output",
		async () => {
			const root = await makeTempDir("pi-studio-import-escape-");
			const cwd = join(root, "workspace");
			const interp = "$" + "{1}";
			const injectExpr = "$" + "{process.exit(1)}";
			const trickyDir = join(cwd, "scripts", "dir'\"`$\\x");
			await mkdir(trickyDir, { recursive: true });
			const trickyName = `run'"\`${interp}.py`;
			const trickyRel = `scripts/dir'"\`$\\x/${trickyName}`;
			await writeFile(
				join(trickyDir, trickyName),
				`#!/usr/bin/env python3\n# Run with \`${injectExpr}\` and "quotes" \\ path\n`,
			);
			const trickyPreview = await runStudioImport(
				{ mode: "preview", sourceKind: "script-wrapper", source: trickyRel, cwd },
				{ hasUI: false },
			);
			expect(trickyPreview.preview).toContain("shell: false");
			expect(trickyPreview.preview).toContain(`const SCRIPT_REL_PATH = ${JSON.stringify(trickyRel)};`);
			expect(trickyPreview.preview).toContain(
				`description: ${JSON.stringify(`Run with \`${injectExpr}\` and 'quotes' \\ path`)},`,
			);
		},
	);
});
