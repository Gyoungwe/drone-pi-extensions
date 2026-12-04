#!/usr/bin/env node

// Packed-package smoke: install the tarball, load both entries through Pi's resource loader, then
// drive a real SDK session (offline faux model) unconfigured, configured with both entries, and
// with only the read-only entry selected by the package resource filter (the bot-session setup).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { installPackedPlugins } from "../../../scripts/packed-plugins.mjs";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-smoke-")));
const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, dir: process.env.PI_KNOWLEDGE_DIR };
const agentDir = join(root, "agent");
await mkdir(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_KNOWLEDGE_DIR;

async function packAndInstall() {
	const output = await execFileAsync(
		"npm",
		["pack", "--json", "--ignore-scripts", "--pack-destination", root],
		{
			cwd: packageRoot,
			maxBuffer: 8 * 1024 * 1024,
		},
	);
	const pack = JSON.parse(output.stdout.trim())[0];
	const files = new Set(pack.files.map((file) => file.path));
	for (const required of [
		"dist/index.mjs",
		"dist/index.readonly.mjs",
		"dist/lib.mjs",
		"dist/lib.d.ts",
		"lib/knowledge/runtime/worker.mjs",
		"lib/knowledge/runtime/.knowledge-worker-manifest.json",
		"build-manifest.json",
		"skills/research-vault/SKILL.md",
		"skills/research-show-me/SKILL.md",
	])
		assert(files.has(required), `npm pack is missing ${required}`);
	for (const path of files)
		assert(!/^(?:ui\/|plugin\.manifest\.json|src\/)/u.test(path), `npm pack must not ship ${path}`);
	const installRoot = join(root, "install");
	await mkdir(installRoot, { recursive: true });
	await installPackedPlugins(installRoot, [join(root, pack.filename)]);
	return { installed: join(installRoot, "node_modules/@gyoungwe/pi-knowledge"), files: files.size };
}

async function modelRuntime() {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(agentDir, "models.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const provider = fauxProvider({ provider: "knowledge-smoke", tokensPerSecond: 100000 });
	runtime.registerNativeProvider(provider.provider);
	await runtime.setRuntimeApiKey("knowledge-smoke", "offline-test-only");
	return { runtime, provider };
}

/** One real SDK session runtime; disposing it fires session_shutdown like the Pi CLI does. */
async function session(paths, tools, responses, settings = SettingsManager.inMemory()) {
	const { runtime: models, provider } = await modelRuntime();
	const loaded = { tools: [] };
	const runtime = await createAgentSessionRuntime(
		async ({ cwd, agentDir: dir, sessionManager }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: dir,
				modelRuntime: models,
				settingsManager: settings,
				resourceLoaderOptions: {
					noExtensions: true,
					noSkills: true,
					noContextFiles: true,
					additionalExtensionPaths: paths,
				},
			});
			loaded.tools = services.resourceLoader
				.getExtensions()
				.extensions.flatMap((extension) => [...extension.tools.keys()]);
			const result = await createAgentSessionFromServices({
				services,
				sessionManager,
				model: provider.getModel(),
				tools,
			});
			return { ...result, services, diagnostics: services.diagnostics };
		},
		{ cwd: root, agentDir, sessionManager: SessionManager.inMemory(root) },
	);
	const registered = loaded.tools;
	const receipts = [];
	const errors = [];
	runtime.session.subscribe((event) => {
		if (event.type === "tool_execution_end") receipts.push(event);
	});
	try {
		await runtime.session.bindExtensions({ onError: (error) => errors.push(error) });
		provider.setResponses([
			fauxAssistantMessage(
				tools.map((name) => fauxToolCall(name, {})),
				{ stopReason: "toolUse" },
			),
			...responses.map((text) => fauxAssistantMessage(text)),
		]);
		await runtime.session.prompt("Report the knowledge state.");
		assert.deepEqual(errors, []);
	} finally {
		await runtime.dispose();
	}
	return { registered, receipts: new Map(receipts.map((receipt) => [receipt.toolName, receipt])) };
}

try {
	const { installed, files } = await packAndInstall();
	const { packageJson, tools } = await loadPiPackage(installed, join(root, "load"));
	assert.deepEqual(packageJson.pi.extensions, ["./dist/index.mjs", "./dist/index.readonly.mjs"]);
	for (const { definition } of tools) {
		assert.equal(definition.exposure, "deferred", definition.name);
		assert.equal(definition.namespace?.name, "domain.knowledge-base", definition.name);
	}
	const full = join(installed, "dist/index.mjs");
	const readOnly = join(installed, "dist/index.readonly.mjs");

	const unconfigured = await session([full, readOnly], ["knowledge_status"], ["Unconfigured."]);
	assert.equal(unconfigured.receipts.get("knowledge_status").result.details.status, "unconfigured");

	const vault = join(root, "Vault");
	await mkdir(join(vault, "Library/Methods"), { recursive: true });
	await writeFile(join(vault, "Library/Methods/smoke.md"), "# Smoke method\nPacked evidence.\n");
	process.env.PI_KNOWLEDGE_DIR = vault;
	// Both orders: the full entry borrows the read-only entry's session either way.
	for (const paths of [
		[full, readOnly],
		[readOnly, full],
	]) {
		const run = await session(paths, ["knowledge_status", "knowledge_tidy_plan"], ["Configured."]);
		assert.equal(
			run.receipts.get("knowledge_status").result.details?.status,
			"configured",
			JSON.stringify(run.receipts.get("knowledge_status").result),
		);
		const tidy = run.receipts.get("knowledge_tidy_plan");
		assert.equal(tidy.isError, false, JSON.stringify(tidy.result));
		assert.equal(tidy.result.details.staged, true);
	}
	const leases = join(agentDir, "pi-knowledge/leases");
	assert.deepEqual(await readdir(leases), [], "the session shutdown must release the writer leases");
	await access(join(agentDir, "pi-knowledge"));

	// Bot sessions select only the read-only entry through the package resource filter.
	const filtered = SettingsManager.inMemory({
		packages: [{ source: installed, extensions: ["dist/index.readonly.mjs"] }],
	});
	const bot = await session([readOnly], ["knowledge_status"], ["Read only."], filtered);
	assert(!bot.registered.includes("knowledge_tidy_plan"), "write tools leaked into the read-only entry");
	assert(!bot.registered.includes("research_update_topic"), "write tools leaked into the read-only entry");
	assert.equal(bot.receipts.get("knowledge_status").result.details.status, "configured");
	console.log(
		JSON.stringify({
			package: packageJson.name,
			version: packageJson.version,
			tarballFiles: files,
			tools: tools.map((tool) => tool.definition.name),
			unconfigured: true,
			bothOrders: true,
			readOnlyOnly: bot.registered.length,
			model: "Official SDK faux provider; offline deterministic model",
		}),
	);
} finally {
	if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
	if (previous.dir === undefined) delete process.env.PI_KNOWLEDGE_DIR;
	else process.env.PI_KNOWLEDGE_DIR = previous.dir;
	await rm(root, { recursive: true, force: true });
}
