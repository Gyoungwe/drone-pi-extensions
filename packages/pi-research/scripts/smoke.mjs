#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = new URL("..", import.meta.url).pathname;
const uiManifest = JSON.parse(await readFile(join(root, "ui/plugin.json"), "utf8"));
const uiBundle = await readFile(join(root, "ui/bundle.js"), "utf8");
assert.deepEqual(
	uiManifest.contributions.map((entry) => entry.region),
	["home.section", "panel.tab", "skills.section", "panel.tab"],
);
for (const exportName of ["ResearchHome", "ResearchCitations", "ResearchConnectors", "ResearchRunsCard"])
	assert.ok(uiBundle.includes(exportName));
const { default: register } = await import(pathToFileURL(join(root, "dist/index.mjs")));
const {
	createConnectorRegistry,
	researchHostLoader,
	registerResearchHost,
	zoteroHostLoader,
	registerZoteroHost,
} = await import(pathToFileURL(join(root, "dist/host.mjs")));
const { default: createDesktopRuntime } = await import(pathToFileURL(join(root, "dist/desktop-runtime.mjs")));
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
const desktopRuntime = await createDesktopRuntime({
	applicationId: "smoke",
	signal: new AbortController().signal,
	resources: [],
	capabilities: {
		call: async () => {
			throw new Error("desktop capability was not expected during load");
		},
	},
	events: { changed() {} },
});
assert.equal(desktopRuntime.operations.status.effect, "read");
assert.equal(desktopRuntime.operations.listRuns.effect, "read");
assert.equal(desktopRuntime.operations.detail.effect, "read");
// A host child session gets only read tools, all declared read; registering them uses no capability.
const child = await desktopRuntime.createNativeSession({ kind: "child", readOnly: true, files: "read" });
const childTools = [];
await child.extension({ registerTool: (tool) => childTools.push(tool.name) });
assert.deepEqual(childTools, [
	"research_search_sources",
	"research_read_source",
	"research_answer_sources",
	"research_status",
	"connector_list",
	"connector_get",
	"research_zotero_status",
]);
assert.deepEqual(Object.keys(child.toolEffects), childTools);
assert.ok(Object.values(child.toolEffects).every((effect) => effect === "read"));
const tools = new Map();
register({
	registerTool(tool) {
		assert.ok(!tools.has(tool.name), `duplicate tool registration: ${tool.name}`);
		tools.set(tool.name, tool);
	},
});
assert.deepEqual(
	[...tools.keys()],
	[
		"research_search_sources",
		"research_read_source",
		"research_deposit_research_note",
		"research_answer_sources",
		"research_status",
		"research_loop",
		"connector_list",
		"connector_get",
	],
);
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
		uiContributions: uiManifest.contributions.map((entry) => entry.id),
		registered: [...tools.keys()],
		childTools,
		connectorIds,
		hostOperations: [...registeredHostOperations.keys()],
		zoteroHostOperations: [...zoteroOperations.keys()],
		zoteroLookup: "found",
		searchCount: search.details.count,
		lifecycleStage: run.details.evidence_gate.stage,
	}),
);
