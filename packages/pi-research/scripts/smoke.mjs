#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";

const root = new URL("..", import.meta.url).pathname;
// Pi's real loader with both entries together: no conflicts, the read-only entry only reads.
const loadDir = await mkdtemp(join(tmpdir(), "pi-research-load-"));
const { tools: loaded } = await loadPiPackage(root, loadDir);
await rm(loadDir, { recursive: true, force: true });
const {
	createConnectorRegistry,
	researchHostLoader,
	registerResearchHost,
	zoteroHostLoader,
	registerZoteroHost,
} = await import(pathToFileURL(join(root, "dist/lib.mjs")));
const hostFiles = new Map([
	["workspace:.pi/research-workspace.json", JSON.stringify({ resultsRoot: "results" })],
	[
		"workspace:results/demo/run-smoke/metadata.json",
		JSON.stringify({
			run_id: "run-smoke",
			result_slug: "demo",
			project: "smoke",
			status: "running",
			evidence_gate: { stage: "created", answerable: false },
		}),
	],
]);
const hostPort = {
	async resolveRoot() {
		return { handle: "workspace" };
	},
	async readText(rootHandle, path) {
		const value = hostFiles.get(`${rootHandle}:${path}`);
		if (value === undefined) {
			const error = new Error("missing");
			error.code = "ENOENT";
			throw error;
		}
		return value;
	},
	async listFiles(_root, path) {
		if (path === "results") return [{ name: "demo", kind: "directory" }];
		if (path === "results/demo") return [{ name: "run-smoke", kind: "directory" }];
		return [];
	},
};
const registeredHostOperations = new Map();
const hostAdapter = registerResearchHost(
	{
		register(name, operation) {
			registeredHostOperations.set(name, operation);
		},
	},
	hostPort,
);
assert.equal(researchHostLoader.contractVersion, 1);
assert.equal(hostAdapter.contractVersion, 1);
assert.deepEqual([...registeredHostOperations.keys()], ["status", "listRuns", "detail"]);
assert.equal((await registeredHostOperations.get("listRuns")({ workspace: "/workspace" })).total, 1);
assert.equal(
	(await registeredHostOperations.get("detail")({ workspace: "/workspace", runDir: "demo/run-smoke" })).runId,
	"run-smoke",
);
const zoteroOperations = new Map();
const zoteroAdapter = registerZoteroHost(
	{
		register(name, operation) {
			zoteroOperations.set(name, operation);
		},
	},
	{
		async read(path) {
			if (path.startsWith("items?"))
				return { data: [{ key: "ABCD1234", data: { DOI: "10.1234/smoke" } }], total: 1 };
			return { data: [], total: 0 };
		},
	},
	{ libraryType: "users", libraryId: "0", verifier: "smoke" },
);
assert.equal(zoteroHostLoader.contractVersion, 1);
assert.equal(zoteroAdapter.contractVersion, 1);
assert.deepEqual([...zoteroOperations.keys()], ["lookup"]);
assert.equal((await zoteroOperations.get("lookup")({ doi: "10.1234/smoke" })).state, "found");
const tools = new Map(loaded.map((tool) => [tool.definition.name, tool.definition]));
const readOnlyTools = [
	"research_search_sources",
	"research_read_source",
	"research_read_pdf_pages",
	"research_answer_sources",
	"research_status",
	"connector_list",
	"connector_get",
	"research_zotero_status",
	"web_search",
	"fetch_content",
	"literature_search",
	"literature_fulltext",
	"citation_verify",
];
const writeTools = [
	"research_deposit_research_note",
	"research_loop",
	"research_zotero_save",
	"research_zotero_update",
];
assert.deepEqual([...tools.keys()].sort(), [...readOnlyTools, ...writeTools].sort());
for (const name of readOnlyTools) assert.equal(tools.get(name).annotations.readOnlyHint, true, name);
for (const name of writeTools) assert.equal(tools.get(name).annotations.readOnlyHint, false, name);
// Every tool is deferred under its capability domain (T768 §4.6): Zotero under knowledge-base, rest under literature-web.
const zoteroTools = new Set(["research_zotero_status", "research_zotero_save", "research_zotero_update"]);
for (const [name, definition] of tools) {
	assert.equal(definition.exposure, "deferred", name);
	assert.equal(
		definition.namespace.name,
		zoteroTools.has(name) ? "domain.knowledge-base" : "domain.literature-web",
		name,
	);
}
const connectorIds = [
	"arxiv",
	"browser",
	"generic-mcp",
	"institutional",
	"search",
	"semantic-scholar",
	"webdav",
	"zotero",
];
assert.deepEqual(
	createConnectorRegistry()
		.list()
		.map(({ id }) => id),
	connectorIds,
);
const listed = await tools.get("connector_list").execute("smoke", {});
assert.deepEqual(
	listed.details.connectors.map(({ id }) => id),
	connectorIds,
);
assert.ok(listed.details.connectors.every(({ permissions }) => permissions.readOnly));
const inspected = await tools.get("connector_get").execute("smoke", { id: "zotero" });
assert.deepEqual(
	inspected.details.connector,
	listed.details.connectors.find(({ id }) => id === "zotero"),
);
const workspace = await mkdtemp(join(tmpdir(), "pi-research-smoke-"));
await writeFile(join(workspace, "research.md"), "# Evidence\nLocal source text\n", "utf8");
const ctx = { cwd: workspace, sessionId: "smoke" };
const search = await tools
	.get("research_search_sources")
	.execute("smoke", { query: "source", source_dir: "." }, new AbortController().signal, () => undefined, ctx);
assert.equal(search.details.count, 1);
const run = await tools
	.get("research_loop")
	.execute("smoke", { action: "start", query: "source" }, new AbortController().signal, () => undefined, ctx);
assert.equal(run.details.evidence_gate.stage, "created");
await rm(workspace, { recursive: true, force: true });
console.log(
	JSON.stringify({
		registered: [...tools.keys()],
		readOnlyTools,
		connectorIds,
		hostOperations: [...registeredHostOperations.keys()],
		zoteroHostOperations: [...zoteroOperations.keys()],
		zoteroLookup: "found",
		searchCount: search.details.count,
		lifecycleStage: run.details.evidence_gate.stage,
	}),
);
