#!/usr/bin/env node
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkTypeScriptConsumer, withPackedInstall } from "../../../scripts/lib/package-smoke.mjs";

await withPackedInstall(
	{
		packageRoot: resolve(import.meta.dirname, ".."),
		packageName: "@gyoungwe/pi-bots",
		prefix: "pi-bots-smoke-",
	},
	async ({ temp, repoRoot, installRoot, packageDir, filename, packageJson, tools }) => {
		assert.equal(packageJson.dependencies, undefined);
		assert.deepEqual(tools.map((tool) => tool.definition.name).sort(), [
			"bot_propose",
			"bot_reply",
			"bot_report",
			"bot_roster",
			"bot_send",
			"bot_wait",
			"handoff_candidates",
			"item_close",
			"item_list",
			"item_note",
			"item_open",
			"item_show",
			"item_update",
			"subagent",
			"subagent_send",
			"subagent_status",
			"subagent_stop",
			"subagent_wait",
		]);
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

		await checkTypeScriptConsumer({
			installRoot,
			repoRoot,
			allowImportingTsExtensions: true,
			source: [
				'import { BOT_EVENTS, validateBrief, type BotDefinition } from "@gyoungwe/pi-bots";',
				'import { BOT_PROPOSAL_CUSTOM_TYPE, readBotRoster, listHandoffs, listRunRecords, readItems, readItem, readWaits, listArmedWaits, type HandoffRecord, type ItemRecord, type WaitRecord, type HandoffStep, type HandoffStepsSummary, type BotProposalDetails } from "@gyoungwe/pi-bots/store";',
				"export const check: [typeof BOT_EVENTS, typeof validateBrief, typeof BOT_PROPOSAL_CUSTOM_TYPE, typeof readBotRoster, typeof listHandoffs, typeof listRunRecords, typeof readItems, typeof readItem, typeof readWaits, typeof listArmedWaits, BotDefinition | undefined, HandoffRecord | undefined, ItemRecord | undefined, WaitRecord | undefined, HandoffStep | undefined, HandoffStepsSummary | undefined, BotProposalDetails | undefined] = [BOT_EVENTS, validateBrief, BOT_PROPOSAL_CUSTOM_TYPE, readBotRoster, listHandoffs, listRunRecords, readItems, readItem, readWaits, listArmedWaits, undefined, undefined, undefined, undefined, undefined, undefined, undefined];",
				"",
			].join("\n"),
		});
		console.log(
			JSON.stringify({ package: packageJson.name, tarball: filename, tools: tools.length, types: "ok" }),
		);
	},
);
