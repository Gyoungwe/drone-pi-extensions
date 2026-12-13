#!/usr/bin/env node

// Install every currently publishable package from real npm tarballs into a
// clean prefix. The probe intentionally uses the native registration surface
// and does not make a model call or touch the user's Pi state.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { installPackedPlugins } from "./packed-plugins.mjs";

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const packageNames = [
	"pi-core",
	"pi-bots",
	"pi-lab-tools",
	"pi-discovery",
	"pi-knowledge",
	"pi-research",
	"pi-analysis",
	"pi-evidence",
	"pi-inquiry",
	"research-suite",
];
const smokeRoot = await mkdtemp(join(tmpdir(), "drone-plugin-install-smoke-"));
const tarballRoot = join(smokeRoot, "tarballs");
const installRoot = join(smokeRoot, "install");
await mkdir(tarballRoot, { recursive: true });
await mkdir(installRoot, { recursive: true });

const packageJsonFor = async (name) =>
	JSON.parse(await readFile(join(root, "packages", name, "package.json"), "utf8"));
const tarballs = {};
try {
	for (const name of packageNames) {
		const packageJson = await packageJsonFor(name);
		const output = await execFileAsync(
			"npm",
			["pack", "--json", "--ignore-scripts", "--pack-destination", tarballRoot],
			{
				cwd: join(root, "packages", name),
				maxBuffer: 8 * 1024 * 1024,
			},
		);
		const metadata = JSON.parse(output.stdout.trim())[0];
		assert(metadata?.filename?.endsWith(".tgz"), `${name} did not produce an npm tarball`);
		tarballs[name] = { packageJson, path: join(tarballRoot, metadata.filename) };
	}

	await installPackedPlugins(
		installRoot,
		packageNames.map((name) => tarballs[name].path),
	);

	for (const name of packageNames) {
		const packageJson = tarballs[name].packageJson;
		const installedRoot = join(installRoot, "node_modules", ...packageJson.name.split("/"));
		const installed = JSON.parse(await readFile(join(installedRoot, "package.json"), "utf8"));
		assert.equal(installed.name, packageJson.name, `${name} installed under the wrong package name`);
	}
	const suiteTarball = tarballs["research-suite"].path;
	const suiteListing = new Set(
		(await execFileAsync("tar", ["-tzf", suiteTarball], { maxBuffer: 8 * 1024 * 1024 })).stdout
			.split(/\r?\n/)
			.filter(Boolean),
	);
	for (const required of [
		"package/node_modules/@gyoungwe/pi-core/dist/index.mjs",
		"package/node_modules/@gyoungwe/pi-knowledge/dist/index.mjs",
		"package/node_modules/@gyoungwe/pi-knowledge/dist/index.readonly.mjs",
		"package/node_modules/@gyoungwe/pi-knowledge/lib/knowledge/runtime/.knowledge-worker-manifest.json",
		"package/node_modules/@gyoungwe/pi-research/dist/index.mjs",
		"package/node_modules/@gyoungwe/pi-research/dist/index.readonly.mjs",
		"package/node_modules/@gyoungwe/pi-knowledge/skills/research-vault/SKILL.md",
		"package/node_modules/@gyoungwe/pi-research/skills/research-workflow/SKILL.md",
	])
		assert(suiteListing.has(required), `research-suite tarball is missing ${required}`);
	assert(
		![...suiteListing].some((entry) => entry.endsWith("pi-knowledge/skills/research-workflow/SKILL.md")),
		"research-suite tarball contains a duplicate pi-knowledge research-workflow skill",
	);

	const { createEventBus, DefaultResourceLoader, SettingsManager } = await import(
		"@earendil-works/pi-coding-agent"
	);

	/** Loads every `pi.extensions` entry of an installed package together, as plain Pi does. */
	async function discoverInstalled(name, expectedTools) {
		const packageRoot = join(installRoot, "node_modules", "@gyoungwe", name);
		const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
		const extensionPaths = packageJson.pi.extensions.map((entry) => join(packageRoot, entry));
		const extensionLoader = new DefaultResourceLoader({
			cwd: installRoot,
			agentDir: join(installRoot, "agent"),
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			additionalExtensionPaths: extensionPaths,
		});
		await extensionLoader.reload();
		const discovered = extensionLoader.getExtensions();
		assert.deepEqual(discovered.errors, [], JSON.stringify(discovered.errors));
		const tools = new Map();
		for (const path of extensionPaths) {
			const extension = discovered.extensions.find((item) => item.path === path);
			assert(extension, `${name} extension ${path} was not discovered by Pi loader`);
			for (const [toolName, tool] of extension.tools) tools.set(toolName, tool);
		}
		assert.deepEqual([...tools.keys()], expectedTools);
		return { tools };
	}
	const piCore = await discoverInstalled("pi-core", [
		"todo",
		"memory_save",
		"ask_user",
		"set_status",
		"workbench_status",
	]);
	const piBots = await discoverInstalled("pi-bots", [
		"subagent",
		"subagent_send",
		"subagent_status",
		"subagent_wait",
		"subagent_stop",
		"handoff_candidates",
		"item_open",
		"item_update",
		"item_note",
		"item_close",
		"bot_wait",
		"bot_propose",
		"bot_send",
		"bot_reply",
		"bot_report",
		"bot_roster",
		"item_list",
		"item_show",
	]);
	const piLabTools = await discoverInstalled("pi-lab-tools", [
		"ssh",
		"direct_job",
		"ssh_probe",
		"task_start",
		"task_cancel",
		"bio_environment",
		"bio_env_registry",
		"omics_fetch",
		"ssh_hosts",
		"bio_db",
		"show_image",
		"compute_route",
		"task_list",
		"task_read",
	]);
	const piAnalysis = await discoverInstalled("pi-analysis", [
		"analysis_run",
		"analysis_list_adapters",
		"analysis_assess_readiness",
		"analysis_prepare_evidence",
	]);
	const piEvidence = await discoverInstalled("pi-evidence", [
		"evidence_capture",
		"evidence_freeze_plan",
		"evidence_validate_analysis_plan",
		"evidence_validate_manifest",
		"evidence_validate_capsule",
		"evidence_verify_replay",
	]);
	const piResearch = await discoverInstalled("pi-research", [
		"research_deposit_research_note",
		"research_loop",
		"research_zotero_save",
		"research_zotero_update",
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
	]);
	const suiteRoot = join(installRoot, "node_modules", "@gyoungwe", "research-suite");
	const suitePackage = JSON.parse(await readFile(join(suiteRoot, "package.json"), "utf8"));
	const suiteExtensions = suitePackage.pi.extensions.map((entry) => join(suiteRoot, entry));
	const suiteLoader = new DefaultResourceLoader({
		cwd: installRoot,
		agentDir: join(installRoot, "agent-suite"),
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		additionalExtensionPaths: suiteExtensions,
	});
	await suiteLoader.reload();
	const suiteLoaded = suiteLoader.getExtensions();
	assert.deepEqual(suiteLoaded.errors, [], JSON.stringify(suiteLoaded.errors));
	assert.equal(suiteLoaded.extensions.length, suitePackage.pi.extensions.length);
	const suiteCore = {
		tools: new Map(
			suiteLoaded.extensions
				.filter((item) => item.path.includes("@gyoungwe/pi-core/dist/"))
				.flatMap((item) => [...item.tools]),
		),
	};
	const suiteKnowledge = suiteLoaded.extensions.find((item) =>
		item.path.endsWith("@gyoungwe/pi-knowledge/dist/index.readonly.mjs"),
	);
	const suiteResearch = {
		tools: new Map(
			suiteLoaded.extensions
				.filter((item) => item.path.includes("@gyoungwe/pi-research/dist/"))
				.flatMap((item) => [...item.tools]),
		),
	};
	assert(suiteCore.tools.size, "research-suite did not load bundled pi-core");
	assert(suiteKnowledge, "research-suite did not load bundled pi-knowledge");
	assert(suiteResearch.tools.size, "research-suite did not load bundled pi-research");
	assert.deepEqual([...suiteCore.tools.keys()], [...piCore.tools.keys()]);
	assert.deepEqual([...suiteResearch.tools.keys()], [...piResearch.tools.keys()]);
	for (const name of ["task_status", "task_plan", "task_wait", "task_reconcile", "task_evidence_restore"])
		assert(!suiteKnowledge.tools.has(name), `${name} leaked into bundled pi-knowledge`);

	const piRoot = join(installRoot, "node_modules", "@gyoungwe", "pi-knowledge");
	const previousKnowledgeDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(smokeRoot, "unconfigured");
	const { default: register } = await import(pathToFileURL(join(piRoot, "dist/index.readonly.mjs")).href);
	const tools = new Map();
	const commands = new Map();
	const pi = {
		events: createEventBus(),
		on() {},
		appendEntry() {},
		getSettings: () => ({}),
		getCommands: () => [...commands.keys()].map((name) => ({ name })),
		sendMessage: async () => undefined,
		sendUserMessage: async () => undefined,
		registerTool(definition) {
			tools.set(definition.name, definition);
		},
		registerCommand(name, definition) {
			commands.set(name, definition);
		},
	};
	register(pi);
	assert(tools.has("knowledge_status"), "installed pi-knowledge did not register knowledge_status");
	assert(tools.has("knowledge_search"), "installed pi-knowledge did not register knowledge_search");
	try {
		const status = await tools
			.get("knowledge_status")
			.execute("combined:status", {}, new AbortController().signal, () => undefined, {
				cwd: installRoot,
				sessionId: "combined-install-smoke",
			});
		assert.equal(status.details.status, "unconfigured");
		console.log(
			JSON.stringify({
				packages: packageNames.map((name) => tarballs[name].packageJson.name),
				installed: true,
				publicRegistryInstall: false,
				piCoreTools: [...piCore.tools.keys()],
				piBotsTools: [...piBots.tools.keys()],
				piLabToolsTools: [...piLabTools.tools.keys()],
				piKnowledgeTools: tools.size,
				piAnalysisTools: [...piAnalysis.tools.keys()],
				piEvidenceTools: [...piEvidence.tools.keys()],
				piResearchTools: [...piResearch.tools.keys()],
				piAnalysisLoaderDiscovered: true,
				knowledgeStatus: status.details.status,
			}),
		);
	} finally {
		if (previousKnowledgeDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousKnowledgeDir;
	}
} finally {
	await rm(smokeRoot, { recursive: true, force: true });
}
