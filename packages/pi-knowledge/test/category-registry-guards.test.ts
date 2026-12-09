import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CATEGORY_REGISTRY_REL_PATH, readVaultCategoryRegistry } from "../src/core/category-registry.js";
import { mutateVaultCategoryRegistry } from "../src/core/category-registry-write.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0).reverse()) await rm(dir, { recursive: true, force: true });
});

async function makeVault(): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-kb-cat-guard-")));
	dirs.push(dir);
	return dir;
}

it("allows Chinese 2-4 char categories with edit distance 1 while blocking exact built-in synonyms", async () => {
	const vault = await makeVault();
	const names = ["临床", "临床学", "病理", "病历", "标书", "试剂", "试验"];
	let rev = 0;
	for (const name of names) {
		const res = await mutateVaultCategoryRegistry(vault, {
			action: "create",
			expectedRevision: rev,
			id: name,
			label: name,
		});
		rev = res.registry.revision;
	}
	const loaded = await readVaultCategoryRegistry(vault);
	for (const name of names) expect(loaded.registry.categories.some((e) => e.id === name)).toBe(true);
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "create",
			expectedRevision: rev,
			id: "论文",
			label: "论文",
		}),
	).rejects.toThrow(/matches built-in category "paper"/i);
});

it("blocks merge hijacking built-in synonyms, stopwords, or another category's aliases", async () => {
	const vault = await makeVault();
	await mutateVaultCategoryRegistry(vault, {
		action: "create",
		expectedRevision: 0,
		id: "biobank",
		label: "样本库",
	});
	await mutateVaultCategoryRegistry(vault, {
		action: "create",
		expectedRevision: 1,
		id: "clinical",
		label: "临床",
		aliases: ["patient-group"],
	});
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "merge",
			expectedRevision: 2,
			sourceId: "论文",
			targetId: "biobank",
		}),
	).rejects.toThrow(/built-in/i);
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "merge",
			expectedRevision: 2,
			sourceId: "misc",
			targetId: "biobank",
		}),
	).rejects.toThrow(/invalid merge source/i);
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "merge",
			expectedRevision: 2,
			sourceId: "patient-group",
			targetId: "biobank",
		}),
	).rejects.toThrow(/collides with existing category "clinical"/i);
});

it("handles BOM, multi-line YAML category, symlinked notes, and concurrent optimistic-lock writes", async () => {
	const vault = await makeVault();
	const outside = await makeVault();
	const externalNote = join(outside, "secret.md");
	await writeFile(externalNote, "---\ncategory: biobank\n---\n# External\n");
	await mkdir(join(vault, "Library/Biobank"), { recursive: true });
	await symlink(externalNote, join(vault, "Library/Biobank/escape.md"));
	await writeFile(
		join(vault, "Library/Biobank/multiline.md"),
		"\uFEFF---\r\ncategory: |\r\n  biobank\r\ntags: [human]\r\n...\r\n# Multi\r\nKeep body.\r\n",
	);
	await writeFile(join(vault, "Library/Biobank/empty-cat.md"), '---\ncategory: ""\n---\n# Empty\n');

	const [r1, r2] = await Promise.allSettled([
		mutateVaultCategoryRegistry(vault, { action: "create", expectedRevision: 0, id: "biobank", label: "B" }),
		mutateVaultCategoryRegistry(vault, { action: "create", expectedRevision: 0, id: "clinical", label: "C" }),
	]);
	expect([r1.status, r2.status].sort()).toEqual(["fulfilled", "rejected"]);
	const loser = r1.status === "fulfilled" ? "clinical" : "biobank";
	await mutateVaultCategoryRegistry(vault, {
		action: "create",
		expectedRevision: 1,
		id: loser,
		label: loser,
	});

	const merged = await mutateVaultCategoryRegistry(vault, {
		action: "merge",
		expectedRevision: 2,
		sourceId: "biobank",
		targetId: "clinical",
		rewriteNotes: true,
	});
	expect(merged.rewritten).toBe(1);
	expect(merged.skipped).toBe(1);
	const rewritten = await readFile(join(vault, "Library/Biobank/multiline.md"), "utf8");
	expect(rewritten.startsWith("\uFEFF---\r\n")).toBe(true);
	expect(rewritten).toContain("category: clinical\r\ntags: [human]\r\n...\r\n");
	expect(rewritten).not.toContain("  biobank");
	expect(await readFile(externalNote, "utf8")).toContain("category: biobank");
});

it("rejects duplicate IDs, malformed aliases, and symlinked registry target files", async () => {
	const vault = await makeVault();
	const outside = await makeVault();
	await mkdir(join(vault, ".pi"), { recursive: true });
	await writeFile(
		join(vault, CATEGORY_REGISTRY_REL_PATH),
		JSON.stringify({
			schema: "pi-knowledge-categories/1",
			version: 1,
			revision: 1,
			updatedAt: "",
			categories: [
				{ id: "clinical", label: "A", aliases: [] },
				{ id: "clinical", label: "B", aliases: [] },
			],
		}),
	);
	expect((await readVaultCategoryRegistry(vault)).warnings[0]).toMatch(/duplicate category id/i);
	await expect(
		mutateVaultCategoryRegistry(vault, { action: "create", expectedRevision: 1, id: "genomic", label: "G" }),
	).rejects.toThrow(/corrupt category registry/i);

	const fileSymVault = await makeVault();
	await mkdir(join(fileSymVault, ".pi"), { recursive: true });
	const extJson = join(outside, "reg.json");
	await writeFile(extJson, "{}");
	await symlink(extJson, join(fileSymVault, CATEGORY_REGISTRY_REL_PATH));
	await expect(readVaultCategoryRegistry(fileSymVault)).rejects.toThrow(/symlink/i);
	await expect(
		mutateVaultCategoryRegistry(fileSymVault, {
			action: "create",
			expectedRevision: 0,
			id: "genomic",
			label: "G",
		}),
	).rejects.toThrow(/symlink/i);
});
