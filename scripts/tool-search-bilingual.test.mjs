import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { toCodemodeIdentifier } from "@earendil-works/pi-codemode";
import { discover, searchCatalog } from "@earendil-works/pi-codemode/discovery";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isInternalPackage } from "./internal-packages.mjs";

const PACKAGES_ROOT = resolve(import.meta.dirname, "../packages");
const CJK_RE = /[\u4e00-\u9fff]/;
const ASCII_ALIAS_RE = /^[a-z][a-z0-9_-]*$/;

const BILINGUAL_QUERIES = [
	// 10 Chinese scientific queries (including all 4 previously failing queries from Item #433)
	{ lang: "zh", query: "搜索知识库笔记", expectedAny: ["knowledge_search"] },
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
		expectedAny: ["knowledge_search"],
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

async function loadDeferredTools() {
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

	const defs = [];
	for (const ext of loader.getExtensions().extensions) {
		for (const [, reg] of ext.tools) {
			if (reg.definition.exposure === "deferred") defs.push(reg.definition);
		}
	}
	return defs;
}

/** Matches Pi 1.9 `tool_search` (`tool-search/tool.js`) catalog construction: last namespace entry wins. */
function buildPi19Catalog(defs) {
	const namespaceMap = new Map();
	const tools = [];
	for (const def of defs) {
		tools.push({
			name: def.name,
			description: def.description ?? "",
			inputSchema: def.parameters,
			namespace: def.namespace?.name,
		});
		if (def.namespace) {
			namespaceMap.set(def.namespace.name, {
				name: def.namespace.name,
				description: def.namespace.description,
				aliases: [...(def.namespace.aliases ?? [])],
			});
		}
	}
	return { tools, namespaces: [...namespaceMap.values()] };
}

test("all deferred tools have Chinese scientific keywords and collision-free ASCII namespace aliases", async () => {
	const defs = await loadDeferredTools();
	const catalog = buildPi19Catalog(defs);
	assert.ok(catalog.tools.length >= 90, `expected >= 90 deferred tools, got ${catalog.tools.length}`);
	const toolNames = new Set(catalog.tools.map((tool) => tool.name));
	for (const retired of [
		"research_search_knowledge",
		"research_knowledge_status",
		"research_topics",
		"research_resume_topic",
		"research_update_topic",
		"research_archive_topic",
		"research_search_explainers",
		"research_archive_explainer",
	]) {
		assert.equal(
			toolNames.has(retired),
			false,
			`retired duplicate/fragment tool still registered: ${retired}`,
		);
	}
	const missingCn = catalog.tools.filter((tool) => !CJK_RE.test(tool.description)).map((tool) => tool.name);
	assert.deepEqual(missingCn, [], `deferred tools missing Chinese keywords: ${missingCn.join(", ")}`);

	const aliasOwner = new Map();
	for (const ns of catalog.namespaces) {
		assert.ok(ns.aliases && ns.aliases.length > 0, `namespace ${ns.name} missing aliases`);
		assert.ok(CJK_RE.test(ns.description ?? ""), `namespace ${ns.name} description missing Chinese keywords`);
		for (const alias of ns.aliases) {
			assert.match(
				alias,
				ASCII_ALIAS_RE,
				`namespace ${ns.name} alias "${alias}" must be an ASCII identifier`,
			);
			const id = toCodemodeIdentifier(alias);
			const prev = aliasOwner.get(id);
			assert.ok(
				!prev || prev === ns.name,
				`namespace alias collision on "${alias}" (${id}): ${prev} vs ${ns.name}`,
			);
			aliasOwner.set(id, ns.name);
			const resolved = discover(catalog, "describeNamespace", [alias]);
			assert.equal(
				resolved?.name,
				ns.name,
				`describeNamespace("${alias}") resolved to ${resolved?.name}, expected ${ns.name}`,
			);
		}
	}
});

test("bilingual tool_search achieves 10/10 Chinese + 10/10 English Top-5 scientific recall in forward and reversed load orders", async () => {
	const defs = await loadDeferredTools();
	for (const [order, orderedDefs] of [
		["forward", defs],
		["reversed", [...defs].reverse()],
	]) {
		const catalog = buildPi19Catalog(orderedDefs);
		const failures = [];
		for (const item of BILINGUAL_QUERIES) {
			const hits = searchCatalog(catalog, item.query, 5).map((tool) => tool.name);
			const matched = item.expectedAny.some((name) => hits.includes(name));
			if (!matched) {
				failures.push(
					`[${order}/${item.lang}] "${item.query}" -> Top-5=${JSON.stringify(hits)}, expected any of ${JSON.stringify(item.expectedAny)}`,
				);
			}
		}
		assert.deepEqual(failures, [], `tool_search Top-5 recall failures:\n${failures.join("\n")}`);
	}
});
