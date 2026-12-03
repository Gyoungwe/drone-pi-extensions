import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyBundledPluginApi } from "../../../scripts/bundled-plugin-api.mjs";
import { pluginApiName, preparePluginApi } from "../../../scripts/prepare-plugin-api.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const suite = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const RESEARCH_TOOLS = [
	"connector_get",
	"connector_list",
	"research_answer_sources",
	"research_deposit_research_note",
	"research_loop",
	"research_read_source",
	"research_search_sources",
	"research_status",
	"research_zotero_save",
	"research_zotero_status",
	"research_zotero_update",
];

test("every bundled entry registers its tools once, with pi-research's full and read-only entries", async () => {
	const expected = [];
	for (const name of suite.bundleDependencies.filter((name) => name !== pluginApiName)) {
		const dependency = JSON.parse(await readFile(join(root, "node_modules", name, "package.json"), "utf8"));
		for (const entry of dependency.pi.extensions)
			expected.push(`./node_modules/${name}/${entry.replace(/^\.\//u, "")}`);
	}
	assert.deepEqual(suite.pi.extensions, expected);
	const knowledgeDir = await mkdtemp(join(tmpdir(), "drone-research-suite-tools-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = knowledgeDir;
	const owners = new Map();
	const events = new EventEmitter();
	let current;
	const pi = {
		registerTool(tool) {
			assert(!owners.has(tool.name), `${tool.name} is registered by ${owners.get(tool.name)} and ${current}`);
			owners.set(tool.name, current);
		},
		registerCommand: () => undefined,
		events: {
			on(name, handler) {
				events.on(name, handler);
				return () => events.off(name, handler);
			},
			emit(name, data) {
				events.emit(name, data);
			},
		},
		on: () => undefined,
		appendEntry: () => undefined,
		sendMessage: () => undefined,
		sendUserMessage: () => undefined,
		getSettings: () => ({}),
	};
	try {
		for (const entry of suite.pi.extensions) {
			current = entry;
			const module = await import(pathToFileURL(join(root, entry)).href);
			module.default(pi);
		}
		const research = [...owners].filter(([, entry]) => entry.includes("/pi-research/")).map(([name]) => name);
		assert.deepEqual(research.sort(), RESEARCH_TOOLS);
		assert(owners.has("task_plan") && owners.has("knowledge_status"), "core and knowledge tools are missing");
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(knowledgeDir, { recursive: true, force: true });
	}
});

test("bundled versions and the public research library match the suite pins", async () => {
	assert.equal(suite.version, "1.0.0");
	await verifyBundledPluginApi(root, await preparePluginApi());
	for (const name of suite.bundleDependencies.filter((name) => name !== pluginApiName)) {
		const dependencyRoot = join(root, "node_modules", ...name.split("/"));
		const dependency = JSON.parse(await readFile(join(dependencyRoot, "package.json"), "utf8"));
		assert.equal(dependency.version, suite.dependencies[name]);
		for (const entry of dependency.pi.extensions)
			assert.ok((await readFile(join(dependencyRoot, entry))).length);
	}
	const researchRoot = join(root, "node_modules/@gyoungwe/pi-research");
	const research = JSON.parse(await readFile(join(researchRoot, "package.json"), "utf8"));
	assert.equal(research.version, "1.0.0");
	const library = await import(pathToFileURL(join(researchRoot, research.exports["."].import)).href);
	assert.equal(typeof library.createResearchLoop, "function");
	assert.equal(typeof library.registerResearchExtension, "function");
	assert.equal(library.default, undefined);
	assert.ok(
		(await readFile(join(researchRoot, research.exports["."].types), "utf8")).includes("createResearchLoop"),
	);
});

test("the aggregate includes the full research gate rather than the former stage-only lifecycle", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "drone-suite-research-gate-"));
	try {
		const research = await import(
			pathToFileURL(join(root, "node_modules/@gyoungwe/pi-research/dist/index.mjs")).href
		);
		const tools = new Map();
		research.default({
			registerTool: (tool) => tools.set(tool.name, tool),
			on: () => undefined,
			events: { on: () => undefined, emit: () => undefined },
			getSettings: () => ({}),
		});
		const tool = tools.get("research_loop");
		const ctx = { cwd: workspace, sessionId: "suite-research" };
		const start = await tool.execute(
			"start",
			{ action: "start", query: "Verify source claims" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(start.details.evidence_gate.answerable, false);
		await assert.rejects(
			tool.execute(
				"claims",
				{ action: "bind_claims", run_dir: start.details.run_dir },
				undefined,
				undefined,
				ctx,
			),
			/sources_archived/,
		);
		await assert.rejects(
			tool.execute(
				"finalize",
				{ action: "finalize", run_dir: start.details.run_dir },
				undefined,
				undefined,
				ctx,
			),
		);
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}
});
