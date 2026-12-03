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
const manifest = JSON.parse(await readFile(join(root, "plugin.manifest.json"), "utf8"));

test("manifest tools equal the tools registered by every bundled extension", async () => {
	assert.deepEqual(suite.pi.extensions, manifest.entrypoints.extensions);
	assert.equal(suite.pi.extensions.length, 4);
	const knowledgeDir = await mkdtemp(join(tmpdir(), "drone-research-suite-tools-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = knowledgeDir;
	const names = [];
	const events = new EventEmitter();
	const pi = {
		registerTool(tool) {
			names.push(tool.name);
		},
		registerCommand() {},
		events: {
			on(name, handler) {
				events.on(name, handler);
				return () => events.off(name, handler);
			},
			emit(name, data) {
				events.emit(name, data);
			},
		},
		on() {},
		getSettings: () => ({}),
		appendEntry() {},
		sendMessage() {},
		sendUserMessage() {},
	};
	try {
		for (const entry of suite.pi.extensions) {
			const module = await import(pathToFileURL(join(root, entry)).href);
			module.default(pi);
		}
		assert.equal(new Set(names).size, names.length, "bundled extension tools must not collide");
		assert.deepEqual([...names].sort(), [...manifest.tools].sort());
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(knowledgeDir, { recursive: true, force: true });
	}
});

test("bundled versions and public research host resources match the suite pins", async () => {
	assert.equal(suite.version, "0.6.1");
	assert.equal(manifest.version, suite.version);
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
	assert.equal(research.version, "0.5.0");
	const host = await import(pathToFileURL(join(researchRoot, research.exports["./host"].import)).href);
	assert.equal(typeof host.createResearchLoop, "function");
	assert.equal(typeof host.registerResearchExtension, "function");
	assert.ok(
		(await readFile(join(researchRoot, research.exports["./host"].types), "utf8")).includes(
			"createResearchLoop",
		),
	);
	const bundledManifest = JSON.parse(await readFile(join(researchRoot, "plugin.manifest.json"), "utf8"));
	for (const key of ["filesystem", "network", "subprocess", "credentials", "externalSideEffects"])
		for (const value of bundledManifest.permissions[key])
			assert.ok(manifest.permissions[key].includes(value));
	assert.equal(manifest.permissions.externalWrites, bundledManifest.permissions.externalWrites);
});

test("the aggregate includes the full research gate rather than the former stage-only lifecycle", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "drone-suite-research-gate-"));
	try {
		const research = await import(
			pathToFileURL(join(root, "node_modules/@gyoungwe/pi-research/dist/index.mjs")).href
		);
		const tools = new Map();
		research.default({ registerTool: (tool) => tools.set(tool.name, tool), on() {} });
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
