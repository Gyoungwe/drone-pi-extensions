import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { createKnowledgeRuntime } from "../src/core/knowledge-runtime.js";
import { classifyNoteCategory, noteCategory } from "../src/core/note-category.js";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { createCategoryManageTool } from "../src/extension/category-tools.js";
import { createHostWrite } from "../src/extension/read-topic.js";
import type { KnowledgeCategoriesResult } from "../src/read/contract.js";
import { createKnowledgeReadModel } from "../src/read/read-model.js";
import { attachedWriter, settingsConfig } from "./helpers/settings-config.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupVaultRuntime() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-kb-cat-disc-")));
	const vault = join(root, "Vault");
	await mkdir(join(vault, "Library/Biobank"), { recursive: true });
	await mkdir(join(vault, "Library/Papers"), { recursive: true });
	await mkdir(join(vault, "Clinical"), { recursive: true });
	await mkdir(join(vault, "Projects/alpha"), { recursive: true });
	await writeFile(
		join(vault, "Library/Papers/smith.md"),
		"---\ntype: paper\n---\n# Smith 2025\nLinks [[Library/Biobank/sample-a]].\n",
	);
	await writeFile(join(vault, "Library/Biobank/sample-a.md"), "# Sample A\nFrom biobank folder.\n");
	await writeFile(
		join(vault, "Clinical/case-1.md"),
		"---\ncategory: clinical-trial\ntype: paper\n---\n# Case 1\nExplicit category wins over type.\n",
	);
	await writeFile(join(vault, "Projects/alpha/plan.md"), "# Alpha plan\nInside Projects.\n");
	await writeFile(
		join(vault, "random-biobank-note.md"),
		"# Uncategorized root note\nShould not create dynamic category from filename.\n",
	);

	const config = settingsConfig(join(root, "state"));
	await config.saveKnowledgeBinding({
		vault,
		profile: "hybrid",
		depositMode: "verified",
		subagentPolicy: "none",
	});
	const writer = attachedWriter(config);
	const host = createKnowledgeRuntimeHost();
	host.configureKnowledgeWorker(
		(_url, options) => new Worker(new URL("../lib/knowledge/runtime/worker.mjs", import.meta.url), options),
	);
	const runtime = createKnowledgeRuntime(config, host, writer);
	cleanups.push(
		() => rm(root, { recursive: true, force: true }),
		() => runtime.dispose(),
	);
	const binding = await config.readKnowledgeBinding({ fresh: true });
	if (!binding) throw new Error("Expected bound vault");
	const reads = createKnowledgeReadModel(runtime);
	const hostWrite = createHostWrite(runtime);
	return { vault, binding, runtime, writer, reads, hostWrite };
}

it("enforces classification priority: frontmatter.category > type > semantic dir > filename", () => {
	expect(
		classifyNoteCategory({
			path: "Library/Papers/a.md",
			body: "---\ncategory: clinical-trial\ntype: paper\n---\n",
		}),
	).toEqual({ id: "clinical-trial", discovered: true, rawLabel: "clinical-trial" });

	expect(
		classifyNoteCategory({
			path: "Library/Papers/b.md",
			body: "---\ntype: genomics\n---\n",
		}),
	).toEqual({ id: "genomic", discovered: true, rawLabel: "genomics" });

	expect(
		classifyNoteCategory({
			path: "Library/Biobank/c.md",
			body: "# No frontmatter\n",
		}),
	).toEqual({ id: "biobank", discovered: true, rawLabel: "Biobank" });

	expect(noteCategory({ path: "Projects/alpha/plan.md", body: "# Plan\n" })).toBe("project");
	expect(noteCategory({ path: "random-biobank-note.md", body: "# Root\n" })).toBe("other");
	expect(noteCategory({ path: "misc/note.md", body: "# Stopword dir\n" })).toBe("other");
	expect(noteCategory({ path: "2026-12/note.md", body: "# Date dir\n" })).toBe("other");
});

it("exposes discovered categories, graph.nodes[].category, recentByCategory, and refreshes cache on registryRevision", async () => {
	const { binding, runtime, reads, hostWrite } = await setupVaultRuntime();

	const initial = await reads.categories({ revision: binding.revision }, null);
	expect(initial.registryRevision).toBe(0);
	expect(initial.discovered.map((item) => item.id)).toEqual(
		expect.arrayContaining(["biobank", "clinical-trial"]),
	);
	expect(initial.counts.paper).toBe(1);
	expect(initial.counts.biobank).toBe(1);
	expect(initial.counts["clinical-trial"]).toBe(1);
	expect(initial.counts.other).toBe(1);

	const graph = await reads.graph({ revision: binding.revision, limit: 50 }, null);
	const byPath = new Map(graph.nodes.map((node) => [node.path, node]));
	expect(byPath.get("Library/Papers/smith.md")?.category).toBe("paper");
	expect(byPath.get("Library/Biobank/sample-a.md")?.category).toBe("biobank");
	expect(byPath.get("Clinical/case-1.md")?.category).toBe("clinical-trial");

	const recent = await reads.recentByCategory({ revision: binding.revision, limit: 5 }, null);
	expect(recent.groups["clinical-trial"]?.[0]?.path).toBe("Clinical/case-1.md");

	// Cache hit check: repeated status + categories at same revision should not re-scan notes
	const service = await runtime.services.getKnowledgeService(binding);
	const s1 = await service.request("status");
	const scansBefore = Number(s1.stats.categoryScans);
	await reads.categories({ revision: binding.revision }, null);
	const s2 = await service.request("status");
	expect(Number(s2.stats.categoryScans)).toBe(scansBefore);

	// Promote via pi-knowledge:categories host write -> registryRevision increments and cache refreshes
	const promoted = (await hostWrite(
		"categories",
		"promote",
		{
			revision: binding.revision,
			expectedRevision: 0,
			id: "biobank",
			label: "生物样本",
		},
		null,
	)) as KnowledgeCategoriesResult;
	expect(promoted.registryRevision).toBe(1);
	expect(promoted.categories.some((entry) => entry.id === "biobank" && entry.label === "生物样本")).toBe(
		true,
	);
	expect(promoted.discovered.some((entry) => entry.id === "biobank")).toBe(false);
	expect(promoted.counts.biobank).toBe(1);

	// Merge clinical-trial into biobank via host write -> immediate alias forwarding
	const merged = (await hostWrite(
		"categories",
		"merge",
		{
			revision: binding.revision,
			expectedRevision: 1,
			sourceId: "clinical-trial",
			targetId: "biobank",
		},
		null,
	)) as KnowledgeCategoriesResult;
	expect(merged.registryRevision).toBe(2);
	expect(merged.counts.biobank).toBe(2);
	expect(merged.discovered.some((entry) => entry.id === "clinical-trial")).toBe(false);

	// Graph cache (both legacy nodes[].category and semantic.nodes[].contentType) must reflect the merge
	const graphAfterMerge = await reads.graph({ revision: binding.revision, limit: 50 }, null);
	const mergedLegacy = new Map(graphAfterMerge.nodes.map((node) => [node.path, node]));
	const mergedSemantic = new Map((graphAfterMerge.semantic?.nodes ?? []).map((node) => [node.path, node]));
	expect(mergedLegacy.get("Clinical/case-1.md")?.category).toBe("biobank");
	expect(mergedSemantic.get("Clinical/case-1.md")?.contentType).toBe("biobank");
	expect(mergedSemantic.get("Library/Biobank/sample-a.md")?.contentType).toBe("biobank");
});

it("invalidates reconcile counts, categories, and graphSnapshots after external edits to .pi/knowledge-categories.json", async () => {
	const { binding, runtime, reads } = await setupVaultRuntime();
	const service = await runtime.services.getKnowledgeService(binding);
	const before = await reads.graph({ revision: binding.revision, limit: 50 }, null);
	expect(before.nodes.find((n) => n.path === "Clinical/case-1.md")?.category).toBe("clinical-trial");

	await mkdir(join(binding.vault, ".pi"), { recursive: true });
	await writeFile(
		join(binding.vault, ".pi/knowledge-categories.json"),
		JSON.stringify({
			schema: "pi-knowledge-categories/1",
			version: 1,
			revision: 1,
			updatedAt: "2026-12-09T00:00:00.000Z",
			categories: [
				{
					id: "paper",
					label: "文献",
					aliases: ["clinical-trial"],
					builtIn: true,
					createdBy: "builtin",
					createdAt: "",
				},
			],
		}),
	);
	const recAfterExternal = (await service.request("reconcile")) as { categoryCounts: Record<string, number> };
	expect(recAfterExternal.categoryCounts.paper).toBe(2);
	const graphAfterExternal = await reads.graph({ revision: binding.revision, limit: 50 }, null);
	expect(graphAfterExternal.nodes.find((n) => n.path === "Clinical/case-1.md")?.category).toBe("paper");
	expect(graphAfterExternal.semantic?.nodes.find((n) => n.path === "Clinical/case-1.md")?.contentType).toBe(
		"paper",
	);
});

it("supports pure Pi tool knowledge_manage_categories for list, create, and collision guard", async () => {
	const { binding, runtime, writer } = await setupVaultRuntime();
	const service = await runtime.services.getKnowledgeService(binding);
	const tool = createCategoryManageTool(async () => ({ binding, project: null, service }), writer);

	const listed = (await tool.execute("call-1", { action: "list" }, undefined, undefined, {})) as {
		details: { status: string; registryRevision: number; discovered: Array<{ id: string }> };
	};
	expect(listed.details.status).toBe("ok");
	expect(listed.details.registryRevision).toBe(0);
	expect(listed.details.discovered.length).toBeGreaterThan(0);

	const created = (await tool.execute(
		"call-2",
		{ action: "create", id: "proteomics", label: "蛋白质组", aliases: ["ms-data"] },
		undefined,
		undefined,
		{},
	)) as { details: { status: string; registryRevision: number; categories: Array<{ id: string }> } };
	expect(created.details.status).toBe("updated");
	expect(created.details.registryRevision).toBe(1);
	expect(created.details.categories.some((entry) => entry.id === "proteomic")).toBe(true);

	await expect(
		tool.execute("call-3", { action: "create", id: "papers", label: "Papers" }, undefined, undefined, {}),
	).rejects.toThrow(/collides|matches built-in/i);
});
