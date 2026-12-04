#!/usr/bin/env node
// Clean-install the packed tarball: Pi loads both entries together without conflicts, the read-only
// entry registers only read-only tools, the store and lib exports work without Pi, and a TypeScript
// consumer type-checks both "." and "./store".
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { installPackedPlugins } from "../../../scripts/packed-plugins.mjs";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(packageRoot, "../..");
const temp = await mkdtemp(join(tmpdir(), "pi-bots-smoke-"));
const installRoot = join(temp, "install");
try {
	await mkdir(installRoot);
	const packed = await execFileAsync(
		"npm",
		["pack", "--json", "--ignore-scripts", "--pack-destination", temp],
		{
			cwd: packageRoot,
			maxBuffer: 8 * 1024 * 1024,
		},
	);
	const metadata = JSON.parse(packed.stdout.trim())[0];
	assert(metadata?.filename?.endsWith(".tgz"), "npm pack did not produce a tarball");
	await installPackedPlugins(installRoot, [join(temp, metadata.filename)]);
	const packageDir = join(installRoot, "node_modules/@gyoungwe/pi-bots");
	const { packageJson, tools } = await loadPiPackage(packageDir, installRoot);
	assert.equal(packageJson.dependencies, undefined);
	assert.deepEqual(tools.map((tool) => tool.definition.name).sort(), [
		"bot_propose",
		"bot_roster",
		"bot_wait",
		"handoff_candidates",
		"item_close",
		"item_list",
		"item_note",
		"item_open",
		"item_show",
		"item_update",
		"subagent",
	]);

	// Verify Pi-free ./store subpath export in plain Node.
	const store = await import(pathToFileURL(join(packageDir, "dist/store.mjs")).href);
	const paths = store.getPiBotsPaths(join(temp, "agent"));
	assert(paths.handoffsDir.endsWith("pi-bots/handoffs"));
	assert(paths.itemsFile.endsWith("pi-bots/items.json"));
	assert(paths.waitsFile.endsWith("pi-bots/waits.json"));
	assert.deepEqual(store.readItems(undefined, paths.agentDir), []);
	assert.deepEqual(store.readWaits(undefined, paths.agentDir), []);
	assert.deepEqual(store.listArmedWaits(paths.agentDir), []);
	assert.equal(typeof store.BOT_PROPOSAL_CUSTOM_TYPE, "string");
	const parsed = store.parseBotMarkdown(
		"---\nname: Scout\nid: scout\ntools: read, grep\n---\nExplore code.\n",
		{
			sourcePath: join(temp, "scout.md"),
			sourceKind: "user",
		},
	);
	assert.equal(parsed.id, "scout");
	assert.deepEqual(parsed.tools, ["read", "grep"]);

	// Verify TypeScript consumer for both "." and "./store".
	await writeFile(
		join(installRoot, "consumer.ts"),
		[
			'import { BOT_EVENTS, validateBrief, type BotDefinition } from "@gyoungwe/pi-bots";',
			'import { BOT_PROPOSAL_CUSTOM_TYPE, readBotRoster, listHandoffs, listRunRecords, readItems, readItem, readWaits, listArmedWaits, type HandoffRecord, type ItemRecord, type WaitRecord, type HandoffStep, type HandoffStepsSummary, type BotProposalDetails } from "@gyoungwe/pi-bots/store";',
			"export const check: [typeof BOT_EVENTS, typeof validateBrief, typeof BOT_PROPOSAL_CUSTOM_TYPE, typeof readBotRoster, typeof listHandoffs, typeof listRunRecords, typeof readItems, typeof readItem, typeof readWaits, typeof listArmedWaits, BotDefinition | undefined, HandoffRecord | undefined, ItemRecord | undefined, WaitRecord | undefined, HandoffStep | undefined, HandoffStepsSummary | undefined, BotProposalDetails | undefined] = [BOT_EVENTS, validateBrief, BOT_PROPOSAL_CUSTOM_TYPE, readBotRoster, listHandoffs, listRunRecords, readItems, readItem, readWaits, listArmedWaits, undefined, undefined, undefined, undefined, undefined, undefined, undefined];",
			"",
		].join("\n"),
	);
	await writeFile(
		join(installRoot, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				target: "ES2022",
				module: "NodeNext",
				moduleResolution: "NodeNext",
				strict: true,
				noEmit: true,
				skipLibCheck: true,
				allowImportingTsExtensions: true,
				types: ["node"],
				typeRoots: [join(repoRoot, "node_modules/@types")],
			},
			files: ["consumer.ts"],
		}),
	);
	await execFileAsync(join(repoRoot, "node_modules/.bin/tsc"), ["-p", installRoot], { cwd: installRoot });
	console.log(
		JSON.stringify({
			package: packageJson.name,
			tarball: metadata.filename,
			tools: tools.length,
			types: "ok",
		}),
	);
} finally {
	await rm(temp, { recursive: true, force: true });
}
