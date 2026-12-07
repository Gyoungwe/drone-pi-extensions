import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { relinkCanvas } from "../src/core/kb-tidy-canvas-relink.js";
import { enrichFrontmatterGentle } from "../src/core/kb-tidy-classify.js";
import { rewriteDataviewBlocks } from "../src/core/kb-tidy-dataview.js";
import { applyAiSuggestionsToPlan, planModeBMigration } from "../src/core/kb-tidy-mode-b.js";
import { applyModeBMigration, rollbackModeBMigration } from "../src/core/kb-tidy-mode-b-apply.js";
import { validateModeBPaths } from "../src/core/kb-tidy-mode-b-paths.js";
import { toFileUrl } from "../src/core/kb-tidy-runs-index.js";
import { allocateProjectSlugs, MAX_SLUG_LENGTH, slugifyProjectName } from "../src/core/kb-tidy-slug.js";
import { createTidyStore } from "../src/core/kb-tidy-store.js";
import { createKnowledgeRuntime } from "../src/core/knowledge-runtime.js";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { createHostWrite } from "../src/extension/read-topic.js";
import { attachedWriter, settingsConfig } from "./helpers/settings-config.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function writeTree(root: string, files: Record<string, string>) {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		await mkdir(dirname(full), { recursive: true });
		await writeFile(full, content);
	}
}

function memoryState() {
	const store = new Map<string, { value: unknown; version: string }>();
	let seq = 0;
	return {
		read: async (path: string) => store.get(path) ?? null,
		write: async (path: string, value: unknown, _expectedVersion: string | null) => {
			store.set(path, { value, version: `v${++seq}` });
		},
		remove: async (path: string, _expectedVersion: string) => {
			store.delete(path);
		},
		list: async (prefix: string) => {
			const base = prefix.endsWith("/") ? prefix : `${prefix}/`;
			return [...store.keys()].filter((key) => key.startsWith(base)).map((key) => key.slice(base.length));
		},
	};
}

describe("Mode B path isolation & symlink scanning (T862 review)", () => {
	it("rejects ..foo child inside source, allows ..foo sibling, blocks case/symlink bypasses", async () => {
		const root = await makeTempDir("mode-b-sec-paths-");
		const src = join(root, "vault");
		await mkdir(src, { recursive: true });

		// ..foo inside source MUST be rejected (not fooled by rel.startsWith(".."))
		expect(() => validateModeBPaths(src, join(src, "..foo"))).toThrow(/outside/i);
		// ..foo as a real sibling outside source MUST be allowed
		expect(validateModeBPaths(src, join(root, "..foo")).target).toBe(join(root, "..foo"));

		// Symlink pointing to source (or non-existent child under symlink to source) MUST be rejected
		const linkToSrc = join(root, "link-to-src");
		await symlink(src, linkToSrc);
		expect(() => validateModeBPaths(src, linkToSrc)).toThrow(/outside/i);
		expect(() => validateModeBPaths(src, join(linkToSrc, "nested-new"))).toThrow(/outside/i);

		if (process.platform === "darwin" || process.platform === "win32") {
			expect(() => validateModeBPaths(src, join(root, "VAULT"))).toThrow(/outside/i);
			expect(() => validateModeBPaths(src, join(root, "VAULT", "sub"))).toThrow(/outside/i);
		}
	});

	it("skips external symlinks and symlink loops during scan without exfiltration or hanging", async () => {
		const root = await makeTempDir("mode-b-sec-sym-");
		const src = join(root, "source");
		const dst = join(root, "target");
		const outside = join(root, "outside");
		await writeTree(src, { "wiki/good.md": "# Good\nSafe note.\n" });
		await writeTree(outside, { "secret.md": "# SECRET\nDo not leak.\n", "dir/deep.md": "# DEEP SECRET\n" });

		await symlink(join(outside, "secret.md"), join(src, "wiki/leak-file.md"));
		await symlink(join(outside, "dir"), join(src, "wiki/leak-dir"));
		await symlink(src, join(src, "wiki/loop-to-root"));

		const plan = await planModeBMigration({ sourceVaultRoot: src, targetVaultRoot: dst });
		expect(plan.items.map((i) => i.sourceRelPath)).toEqual(["wiki/good.md"]);

		// Passing a symlink directory via subDirs must also refuse to exfiltrate
		const subPlan = await planModeBMigration({
			sourceVaultRoot: src,
			targetVaultRoot: dst,
			subDirs: ["wiki/leak-dir"],
		});
		expect(subPlan.items).toEqual([]);
	});
});

describe("Mode B input validation & AI collision safety (T862 review)", () => {
	it("strictly rejects traversal and absolute paths in subDirs, slugOverrides, and aiSuggestions", async () => {
		const root = await makeTempDir("mode-b-sec-inputs-");
		const src = join(root, "source");
		const dst = join(root, "target");
		await writeTree(src, {
			"10-Projects/10.01 Alpha/note.md": "# Alpha\n",
			"loose.md": "# Loose\n",
		});

		await expect(
			planModeBMigration({ sourceVaultRoot: src, targetVaultRoot: dst, subDirs: ["../escape"] }),
		).rejects.toThrow(/traversal/i);
		await expect(
			planModeBMigration({ sourceVaultRoot: src, targetVaultRoot: dst, subDirs: ["/etc"] }),
		).rejects.toThrow(/relative path/i);

		await expect(
			planModeBMigration({
				sourceVaultRoot: src,
				targetVaultRoot: dst,
				slugOverrides: { "10.01 Alpha": "../escape" },
			}),
		).rejects.toThrow(/path separators or traversal/i);
		await expect(
			planModeBMigration({
				sourceVaultRoot: src,
				targetVaultRoot: dst,
				slugOverrides: { "10.01 Alpha": "/etc/passwd" },
			}),
		).rejects.toThrow(/path separators or traversal/i);
		expect(() => allocateProjectSlugs(["Alpha"], { unused: "a/b" })).toThrow(/path separators or traversal/i);

		const plan = await planModeBMigration({ sourceVaultRoot: src, targetVaultRoot: dst });
		expect(() =>
			applyAiSuggestionsToPlan(plan, [{ path: "loose.md", targetDir: "../../outside", type: "wiki" }]),
		).toThrow(/traversal/i);
		expect(() =>
			applyAiSuggestionsToPlan(plan, [{ path: "loose.md", targetDir: "/etc", type: "wiki" }]),
		).toThrow(/relative path/i);
		expect(() =>
			applyAiSuggestionsToPlan(plan, [
				{ path: "loose.md", targetDir: "Wiki", type: "wiki", project: "../bad" },
			]),
		).toThrow(/path separators or traversal/i);
	});

	it("prevents AI suggestion target collisions with later unmapped items", async () => {
		const root = await makeTempDir("mode-b-ai-collision-");
		const src = join(root, "source");
		const dst = join(root, "target");
		await writeTree(src, {
			"a-loose/shared.md": "# Loose Shared\n",
			"wiki/shared.md": "# Existing Wiki Shared\n",
		});
		const plan = await planModeBMigration({ sourceVaultRoot: src, targetVaultRoot: dst });
		const refined = applyAiSuggestionsToPlan(plan, [
			{ path: "a-loose/shared.md", targetDir: "Wiki", type: "concept" },
		]);
		const targets = refined.items.map((i) => i.targetRelPath).sort();
		expect(targets).toEqual(["Wiki/shared-2.md", "Wiki/shared.md"]);
	});
});

describe("Mode B rollback & topic identifier containment (T862 review)", () => {
	it("refuses rollback deletions outside targetVaultRoot via manifest .. or symlinks", async () => {
		const root = await makeTempDir("mode-b-sec-rollback-");
		const target = join(root, "target");
		const outside = join(root, "outside");
		await writeTree(outside, { "keep.txt": "precious\n", "nested/stay.md": "stay\n" });
		await mkdir(target, { recursive: true });

		const store = createTidyStore(memoryState(), "sec-rollback");
		await store.write("mode-b/batch-traversal", {
			batchId: "batch-traversal",
			planId: "a".repeat(64),
			targetVaultRoot: target,
			createdFiles: ["../outside/keep.txt"],
			createdAt: 1,
		});
		await expect(rollbackModeBMigration("batch-traversal", store)).rejects.toThrow(/traversal/i);
		expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("precious\n");

		await symlink(join(outside, "nested"), join(target, "Wiki"));
		await store.write("mode-b/batch-symlink", {
			batchId: "batch-symlink",
			planId: "b".repeat(64),
			targetVaultRoot: target,
			createdFiles: ["Wiki/stay.md"],
			createdAt: 1,
		});
		await expect(rollbackModeBMigration("batch-symlink", store)).rejects.toThrow(/symlink/i);
		expect(await readFile(join(outside, "nested/stay.md"), "utf8")).toBe("stay\n");
	});

	it("blocks tampered plan items and invalid planId/batchId over host topic", async () => {
		const root = await makeTempDir("mode-b-sec-topic-");
		const src = join(root, "source");
		const dst = join(root, "target");
		const outside = join(root, "outside");
		await writeTree(src, { "wiki/a.md": "# A\n" });
		await writeTree(outside, { "secret.md": "top-secret\n" });

		const plan = await planModeBMigration({ sourceVaultRoot: src, targetVaultRoot: dst });
		plan.items.push({
			sourceRelPath: "../outside/secret.md",
			targetRelPath: "../pwned.md",
			kind: "markdown",
			sizeBytes: 10,
		});
		const res = await applyModeBMigration(plan);
		expect(res.errors.length).toBe(1);
		await expect(stat(join(root, "pwned.md"))).rejects.toThrow();

		const config = settingsConfig(join(root, "state"));
		const runtime = createKnowledgeRuntime(config, createKnowledgeRuntimeHost(), attachedWriter(config));
		cleanups.push(() => runtime.dispose());
		const hostWrite = createHostWrite(runtime);
		await expect(
			hostWrite("tidy", "modeBApply", { planId: "../escape", targetVaultRoot: dst }, null),
		).rejects.toThrow(/Invalid tidy plan ID/i);
		await expect(
			hostWrite("tidy", "modeBUndo", { batchId: "../escape", targetVaultRoot: dst }, null),
		).rejects.toThrow(/safe identifier/i);
	});
});

describe("Mode B Canvas & Dataview edge cases (T862 review)", () => {
	it("handles malformed Canvas JSON, encodes special chars in file:// URLs, and blocks .. external URLs", () => {
		const bad = relinkCanvas("bad.canvas", "{not-json", new Map());
		expect(bad.changed).toBe(false);
		expect(bad.parseError).toBeTruthy();

		const input = JSON.stringify({
			nodes: [
				{ id: "ok", type: "file", file: "raw/data #1 中文 50%.pdf", subpath: "#page=2", x: 0, y: 0 },
				{ id: "evil", type: "file", file: "../../etc/passwd", x: 10, y: 10 },
			],
			edges: [],
		});
		const res = relinkCanvas("map.canvas", input, new Map(), {
			sourceVaultRoot: "/tmp/my vault",
			isExternalFile: () => true,
		});
		const parsed = JSON.parse(res.text);
		expect(parsed.nodes[0].file).toContain("%20");
		expect(parsed.nodes[0].file).toContain("%231");
		expect(parsed.nodes[0].file).toContain("%25.pdf");
		expect(parsed.nodes[0].subpath).toBe("#page=2");
		expect(parsed.nodes[1].file).toBe("../../etc/passwd");
		expect(res.stats.unresolved).toBe(1);
	});

	it("handles tilde/indented fences, inline code, keywords inside quotes, escaped quotes, multiline FROM, and dataviewjs", () => {
		const note = [
			"```dataview``` is mentioned inline here.",
			"",
			"  ~~~~dataview",
			'  TABLE status AS "Notes from lab"',
			'  from "10-Projects/Limit Analysis"',
			'    OR "10-Projects/A\\"B" WHERE status != "copied from archive"',
			"  ~~~~",
			"",
			"```dataviewjs",
			"const p = dv.pages('\"wiki\"');",
			"```",
		].join("\n");
		const dirMap = new Map<string, readonly string[]>([
			["10-Projects/Limit Analysis", ["Projects/limit-analysis"]],
			['10-Projects/A"B', ["Projects/a-b"]],
			["wiki", ["Wiki"]],
		]);
		const res = rewriteDataviewBlocks("dash.md", note, dirMap);
		expect(res.dqlBlocks).toBe(1);
		expect(res.dataviewJsBlocks).toBe(1);
		expect(res.text).toContain('TABLE status AS "Notes from lab"');
		expect(res.text).toContain('from "Projects/limit-analysis"');
		expect(res.text).toContain('OR "Projects/a-b" WHERE status != "copied from archive"');
		expect(res.text).toContain("const p = dv.pages('\"wiki\"');");
		expect(res.manualReviewItems.filter((m) => m.kind === "dql-unresolved")).toEqual([]);
		expect(res.manualReviewItems.some((m) => m.kind === "dataviewjs" && m.line === 10)).toBe(true);
	});
});

describe("Mode B slug, CRLF, and managed-index preservation (T862 review)", () => {
	it("handles pure punctuation, emoji, super-long names (<=80 chars), case collisions, and URL parens", () => {
		expect(slugifyProjectName("!!!")).toMatch(/^proj-[0-9a-f]{6}$/);
		expect(slugifyProjectName("🧬🦋🔬")).toMatch(/^proj-[0-9a-f]{6}$/);
		const longA = slugifyProjectName(`${"very-long-bioinformatics-project-".repeat(10)}alpha`);
		const longB = slugifyProjectName(`${"very-long-bioinformatics-project-".repeat(10)}beta`);
		expect(longA.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
		expect(longB.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
		expect(longA).not.toBe(longB);
		expect(longA).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

		const slugs = allocateProjectSlugs(["Alpha", "alpha"]);
		expect([...slugs.values()].sort()).toEqual(["alpha", "alpha-2"]);

		expect(toFileUrl("/tmp/Analysis (2026)/run1")).toContain("%282026%29");
	});

	it("preserves CRLF frontmatter, ## Human review across re-runs, and migrated Home.md body", async () => {
		const crlf = "---\r\ntitle: CRLF Note\r\n---\r\n# Heading\r\nBody.\r\n";
		const enriched = enrichFrontmatterGentle(crlf, {
			type: "wiki",
			noteClass: "knowledge",
			project: "shared",
			status: "verified",
			summary: "CRLF summary",
		});
		expect(enriched).toContain("type: wiki\r\n");
		expect(enriched).not.toMatch(/(?<!\r)\n/);

		const root = await makeTempDir("mode-b-managed-preserve-");
		const src = join(root, "source");
		const dst = join(root, "target");
		await writeTree(src, {
			"Home.md": "# Original Home\nKeep this dashboard paragraph.\n",
			"10-Projects/10.01 Alpha/note.md": "# Alpha Note\n",
		});
		const plan = await planModeBMigration({ sourceVaultRoot: src, targetVaultRoot: dst });
		await applyModeBMigration(plan);

		const home1 = await readFile(join(dst, "Home.md"), "utf8");
		expect(home1).toContain("<!-- pi-agent:managed:start -->");
		expect(home1).toContain("Keep this dashboard paragraph.");

		// Append human note to Project README and re-apply; human review must survive
		const readmePath = join(dst, "Projects/alpha/README.md");
		await writeFile(readmePath, `${await readFile(readmePath, "utf8")}My manual review note.\n`);
		await applyModeBMigration(plan);
		expect(await readFile(readmePath, "utf8")).toContain("My manual review note.");
	});
});
