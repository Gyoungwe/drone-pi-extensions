import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	CATEGORY_REGISTRY_REL_PATH,
	CategoryRegistryConflictError,
	isValidDynamicCategorySlug,
	KNOWLEDGE_CATEGORIES,
	MAX_CUSTOM_CATEGORIES,
	normalizeCategoryToken,
	readVaultCategoryRegistry,
	sectorAngleForCategory,
} from "../src/core/category-registry.js";
import { mutateVaultCategoryRegistry } from "../src/core/category-registry-write.js";
import { validateFrontmatter } from "../src/core/ingest-frontmatter.js";
import { noteCategory } from "../src/core/note-category.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0).reverse()) await rm(dir, { recursive: true, force: true });
});

async function makeVault(): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-kb-cat-reg-")));
	dirs.push(dir);
	return dir;
}

it("returns 10 built-in seeds lazily without writing .pi/knowledge-categories.json", async () => {
	const vault = await makeVault();
	const loaded = await readVaultCategoryRegistry(vault);
	expect(loaded.revision).toBe(0);
	expect(loaded.warnings).toEqual([]);
	expect(loaded.registry.categories.map((entry) => entry.id)).toEqual([...KNOWLEDGE_CATEGORIES]);
	await expect(stat(join(vault, CATEGORY_REGISTRY_REL_PATH))).rejects.toThrow();
});

it("normalizes tokens and enforces stopword, date, and slug guardrails", () => {
	expect(normalizeCategoryToken("  Lab_Protocols / ")).toBe("lab-protocols");
	expect(normalizeCategoryToken("Studies")).toBe("study");
	expect(normalizeCategoryToken("Cohorts")).toBe("cohort");
	expect(normalizeCategoryToken("Analysis")).toBe("analysis");
	expect(isValidDynamicCategorySlug("clinical-cohort")).toBe(true);
	expect(isValidDynamicCategorySlug("临床队列")).toBe(true);
	expect(isValidDynamicCategorySlug("misc")).toBe(false);
	expect(isValidDynamicCategorySlug("notes")).toBe(false);
	expect(isValidDynamicCategorySlug("2026-12")).toBe(false);
	expect(isValidDynamicCategorySlug("a")).toBe(false);
});

it("supports create, rename (custom + built-in), promote, delete, and atomic read-back", async () => {
	const vault = await makeVault();
	const created = await mutateVaultCategoryRegistry(vault, {
		action: "create",
		expectedRevision: 0,
		id: "clinical-cohort",
		label: "临床队列",
		aliases: ["cohort", "patients"],
		folder: "Library/Clinical",
	});
	expect(created.registry.revision).toBe(1);
	const rawOnDisk = JSON.parse(await readFile(join(vault, CATEGORY_REGISTRY_REL_PATH), "utf8"));
	expect(rawOnDisk.revision).toBe(1);
	expect(rawOnDisk.categories).toHaveLength(1);

	const renamedBuiltin = await mutateVaultCategoryRegistry(vault, {
		action: "rename",
		expectedRevision: 1,
		id: "paper",
		label: "期刊论文",
		aliases: ["manuscript"],
	});
	expect(renamedBuiltin.registry.revision).toBe(2);
	const paperEntry = renamedBuiltin.registry.categories.find((entry) => entry.id === "paper");
	expect(paperEntry?.label).toBe("期刊论文");
	expect(paperEntry?.aliases).toContain("manuscript");

	const promoted = await mutateVaultCategoryRegistry(vault, {
		action: "promote",
		expectedRevision: 2,
		id: "biobank",
		label: "生物样本",
	});
	expect(promoted.registry.revision).toBe(3);
	expect(promoted.registry.categories.some((entry) => entry.id === "biobank" && !entry.builtIn)).toBe(true);

	await expect(
		mutateVaultCategoryRegistry(vault, { action: "delete", expectedRevision: 3, id: "wiki" }),
	).rejects.toThrow(/cannot be deleted/i);

	const deleted = await mutateVaultCategoryRegistry(vault, {
		action: "delete",
		expectedRevision: 3,
		id: "biobank",
	});
	expect(deleted.registry.revision).toBe(4);
	expect(deleted.registry.categories.some((entry) => entry.id === "biobank")).toBe(false);
});

it("blocks synonym collisions, near-duplicate IDs, and custom category limit", async () => {
	const vault = await makeVault();
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "create",
			expectedRevision: 0,
			id: "protocol",
			label: "Protocol",
		}),
	).rejects.toThrow(/collides|matches built-in/i);

	await mutateVaultCategoryRegistry(vault, {
		action: "create",
		expectedRevision: 0,
		id: "biobank",
		label: "Biobank",
		aliases: ["specimen"],
	});
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "create",
			expectedRevision: 1,
			id: "biobnk",
			label: "Biobnk",
		}),
	).rejects.toThrow(/too close.*biobank/i);
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "create",
			expectedRevision: 1,
			id: "registry-x",
			label: "Specimen",
		}),
	).rejects.toThrow(/collides.*biobank/i);

	let rev = 1;
	for (let i = 1; i < MAX_CUSTOM_CATEGORIES; i++) {
		const res = await mutateVaultCategoryRegistry(vault, {
			action: "create",
			expectedRevision: rev,
			id: `cat-${i}-grp-${i * 17}`,
			label: `Domain ${i}-${i * 17}`,
		});
		rev = res.registry.revision;
	}
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "create",
			expectedRevision: rev,
			id: "overflow-cat",
			label: "Overflow",
		}),
	).rejects.toThrow(/limit reached/i);
});

it("merges via alias forwarding and optionally rewrites note frontmatter on disk", async () => {
	const vault = await makeVault();
	await mkdir(join(vault, "Library/Biobank"), { recursive: true });
	await writeFile(
		join(vault, "Library/Biobank/sample-1.md"),
		"---\ncategory: biobank\ntags: [human]\n---\n# Sample 1\nBody stays.\n",
	);
	await writeFile(join(vault, "Library/Biobank/sample-2.md"), "# Sample 2 without frontmatter\n");
	await mutateVaultCategoryRegistry(vault, {
		action: "create",
		expectedRevision: 0,
		id: "biobank",
		label: "Biobank",
		aliases: ["sample-bank"],
	});
	await mutateVaultCategoryRegistry(vault, {
		action: "create",
		expectedRevision: 1,
		id: "clinical",
		label: "Clinical",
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
	expect(merged.registry.categories.some((entry) => entry.id === "biobank")).toBe(false);
	const clinical = merged.registry.categories.find((entry) => entry.id === "clinical");
	expect(clinical?.aliases).toEqual(expect.arrayContaining(["biobank", "sample-bank"]));

	const rewrittenText = await readFile(join(vault, "Library/Biobank/sample-1.md"), "utf8");
	expect(rewrittenText).toContain("category: clinical");
	expect(rewrittenText).toContain("tags: [human]");
	expect(rewrittenText).toContain("Body stays.");
	expect(noteCategory({ path: "Library/Biobank/sample-2.md", body: "# Sample 2\n" }, merged.registry)).toBe(
		"clinical",
	);
});

it("enforces expectedRevision optimistic lock, rejects symlink escape, and protects corrupt files", async () => {
	const vault = await makeVault();
	await mutateVaultCategoryRegistry(vault, {
		action: "create",
		expectedRevision: 0,
		id: "clinical",
		label: "Clinical",
	});
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "create",
			expectedRevision: 0,
			id: "genomics",
			label: "Genomics",
		}),
	).rejects.toBeInstanceOf(CategoryRegistryConflictError);

	await writeFile(join(vault, CATEGORY_REGISTRY_REL_PATH), "{not-valid-json");
	const degraded = await readVaultCategoryRegistry(vault);
	expect(degraded.revision).toBe(0);
	expect(degraded.warnings.length).toBe(1);
	expect(degraded.registry.categories).toHaveLength(KNOWLEDGE_CATEGORIES.length);
	await expect(
		mutateVaultCategoryRegistry(vault, {
			action: "create",
			expectedRevision: 0,
			id: "proteomics",
			label: "Proteomics",
		}),
	).rejects.toThrow(/corrupt category registry/i);

	const symlinkVault = await makeVault();
	const outside = await makeVault();
	await symlink(outside, join(symlinkVault, ".pi"));
	await expect(readVaultCategoryRegistry(symlinkVault)).rejects.toThrow(/symlink/i);
	await expect(
		mutateVaultCategoryRegistry(symlinkVault, {
			action: "create",
			expectedRevision: 0,
			id: "proteomics",
			label: "Proteomics",
		}),
	).rejects.toThrow(/symlink/i);
});

it("accepts optional Obsidian category in ingest-frontmatter and computes deterministic sector angles", () => {
	const validated = validateFrontmatter({
		category: "clinical-cohort",
		project: "shared",
		status: "candidate",
	});
	expect(validated.errors).toEqual([]);
	expect(validated.value?.class).toBe("knowledge");
	expect(validated.value?.category).toBe("clinical-cohort");

	const a1 = sectorAngleForCategory("clinical-cohort", { paper: 1.5 });
	const a2 = sectorAngleForCategory("clinical-cohort", { paper: 1.5 });
	expect(a1).toBe(a2);
	expect(sectorAngleForCategory("paper", { paper: 1.5 })).toBe(1.5);
});
