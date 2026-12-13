import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { searchCatalog } from "@earendil-works/pi-codemode/discovery";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isInternalPackage } from "./internal-packages.mjs";

const PACKAGES_ROOT = resolve(import.meta.dirname, "../packages");
const CJK_RE = /[\u4e00-\u9fff]/;

const BILINGUAL_QUERIES = [
	// 10 Chinese scientific queries (including all 4 previously failing queries from Item #433)
	{ lang: "zh", query: "搜索知识库笔记", expectedAny: ["knowledge_search", "research_search_knowledge"] },
	{ lang: "zh", query: "差异表达分析复现核验", expectedAny: ["evidence_verify_replay"] },
	{ lang: "zh", query: "查询研究待办事项", expectedAny: ["item_list", "workbench_status"] },
	{ lang: "zh", query: "核验引文 DOI 真假", expectedAny: ["citation_verify"] },
	{ lang: "zh", query: "检索 PubMed 学术文献", expectedAny: ["literature_search"] },
	{ lang: "zh", query: "获取论文开放获取全文", expectedAny: ["literature_fulltext"] },
	{ lang: "zh", query: "保存论文到 Zotero 文献库", expectedAny: ["research_zotero_save"] },
	{ lang: "zh", query: "远程 SSH 执行生信算力命令", expectedAny: ["ssh"] },
	{ lang: "zh", query: "下载 GEO SRA 测序数据 FASTQ", expectedAny: ["omics_fetch"] },
	{ lang: "zh", query: "查询 NCBI UniProt 基因蛋白数据库", expectedAny: ["bio_db"] },
	// 10 English scientific queries
	{
		lang: "en",
		query: "search Obsidian knowledge vault notes",
		expectedAny: ["knowledge_search", "research_search_knowledge"],
	},
	{ lang: "en", query: "verify citation DOI hallucination retraction", expectedAny: ["citation_verify"] },
	{ lang: "en", query: "search PubMed Crossref literature", expectedAny: ["literature_search"] },
	{ lang: "en", query: "fetch open access full text Europe PMC", expectedAny: ["literature_fulltext"] },
	{ lang: "en", query: "save bibliographic paper to Zotero library", expectedAny: ["research_zotero_save"] },
	{ lang: "en", query: "verify replay checkpoint evidence capsule", expectedAny: ["evidence_verify_replay"] },
	{ lang: "en", query: "run remote SSH command on compute host", expectedAny: ["ssh"] },
	{ lang: "en", query: "download FASTQ omics samplesheet GEO SRA", expectedAny: ["omics_fetch"] },
	{ lang: "en", query: "query NCBI GEO UniProt biological databases", expectedAny: ["bio_db"] },
	{ lang: "en", query: "list research items ledger status", expectedAny: ["item_list"] },
];

async function loadDeferredCatalog() {
	const dirs = (await readdir(PACKAGES_ROOT, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && !isInternalPackage(join(PACKAGES_ROOT, entry.name)))
		.map((entry) => entry.name)
		.sort();
	const extPaths = [];
	for (const name of dirs) {
		if (name === "research-suite") continue;
		const pkg = JSON.parse(await readFile(join(PACKAGES_ROOT, name, "package.json"), "utf8"));
		for (const rel of pkg.pi?.extensions ?? []) {
			extPaths.push(resolve(PACKAGES_ROOT, name, rel));
		}
	}
	const loader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: tmpdir(),
		settingsManager: SettingsManager.inMemory({}),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		additionalExtensionPaths: extPaths,
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, [], "expected zero extension load errors");

	const tools = [];
	const namespaceMap = new Map();
	for (const ext of loader.getExtensions().extensions) {
		for (const [, reg] of ext.tools) {
			const def = reg.definition;
			if (def.exposure !== "deferred") continue;
			tools.push({
				name: def.name,
				description: def.description ?? "",
				inputSchema: def.parameters,
				namespace: def.namespace?.name,
			});
			if (def.namespace) {
				const existing = namespaceMap.get(def.namespace.name);
				if (!existing) {
					namespaceMap.set(def.namespace.name, {
						name: def.namespace.name,
						description: def.namespace.description,
						aliases: [...(def.namespace.aliases ?? [])],
					});
				} else {
					const mergedAliases = new Set([...(existing.aliases ?? []), ...(def.namespace.aliases ?? [])]);
					existing.aliases = [...mergedAliases];
					if (def.namespace.description && !existing.description?.includes(def.namespace.description)) {
						existing.description = [existing.description, def.namespace.description]
							.filter(Boolean)
							.join(" ");
					}
				}
			}
		}
	}
	return { tools, namespaces: [...namespaceMap.values()] };
}

test("all deferred tools have Chinese scientific keywords and namespace aliases", async () => {
	const catalog = await loadDeferredCatalog();
	assert.ok(catalog.tools.length >= 100, `expected >= 100 deferred tools, got ${catalog.tools.length}`);
	const missingCn = catalog.tools.filter((tool) => !CJK_RE.test(tool.description)).map((tool) => tool.name);
	assert.deepEqual(missingCn, [], `deferred tools missing Chinese keywords: ${missingCn.join(", ")}`);
	const missingAliases = catalog.namespaces
		.filter((ns) => !ns.aliases || ns.aliases.length === 0)
		.map((ns) => ns.name);
	assert.deepEqual(missingAliases, [], `namespaces missing aliases: ${missingAliases.join(", ")}`);
});

test("bilingual tool_search achieves 10/10 Chinese + 10/10 English Top-5 scientific recall", async () => {
	const catalog = await loadDeferredCatalog();
	const failures = [];
	for (const item of BILINGUAL_QUERIES) {
		const hits = searchCatalog(catalog, item.query, 5).map((tool) => tool.name);
		const matched = item.expectedAny.some((name) => hits.includes(name));
		if (!matched) {
			failures.push(
				`[${item.lang}] "${item.query}" -> Top-5=${JSON.stringify(hits)}, expected any of ${JSON.stringify(item.expectedAny)}`,
			);
		}
	}
	assert.deepEqual(failures, [], `tool_search Top-5 recall failures:\n${failures.join("\n")}`);
});
