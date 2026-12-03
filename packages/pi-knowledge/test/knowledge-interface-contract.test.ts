import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createKnowledgeConfigApi } from "../src/core/config.js";
import { createKnowledgeRuntime, type KnowledgeRuntime } from "../src/core/knowledge-runtime.js";
import { createKnowledgePublication } from "../src/core/publication.js";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import {
	createKnowledgeInterface,
	type KnowledgeInterfaceDependencies,
} from "../src/extension/internal-knowledge-extension.js";
import { attachedWriter } from "./helpers/settings-config.js";

// Locks the observable registration order of the knowledge interface (T633 split):
// Pi runs hooks and lists tools in registration order, so a refactor must not reorder them.
function recordingPi() {
	const calls: string[] = [];
	const pi = {
		on: (name: string) => calls.push(`on:${name}`),
		registerTool: (tool: { name: string }) => calls.push(`tool:${tool.name}`),
		registerCommand: (name: string) => calls.push(`command:${name}`),
		appendEntry: () => calls.push("appendEntry"),
		sendMessage: () => calls.push("sendMessage"),
		events: {
			on: (name: string) => {
				calls.push(`events.on:${name}`);
				return () => calls.push(`events.off:${name}`);
			},
			emit: (name: string) => calls.push(`events.emit:${name}`),
		},
	};
	return { pi, calls };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

async function dependencies(available: boolean): Promise<KnowledgeInterfaceDependencies> {
	const root = await mkdtemp(join(tmpdir(), "knowledge-interface-contract-"));
	const config = createKnowledgeConfigApi(undefined, join(root, "state"));
	const owner: KnowledgeRuntime = createKnowledgeRuntime(
		config,
		createKnowledgeRuntimeHost(),
		attachedWriter(config),
	);
	cleanup.push(
		() => rm(root, { recursive: true, force: true }),
		() => owner.dispose(),
	);
	return {
		host: owner.host,
		config: owner.config,
		available: () => available,
		services: owner.services,
		publication: createKnowledgePublication(
			owner.ui,
			owner.reviewPolicy,
			owner.config,
			new AbortController().signal,
		),
		delivery: owner.delivery,
		specialists: owner.specialistTools,
		topics: owner.topics,
		ui: owner.ui,
		wiki: owner.wiki,
	};
}

const BASE = [
	"events.on:drone:acceptance-verifier/request/v1",
	"events.emit:drone:acceptance-verifier/v1",
	"on:session_shutdown",
	"events.on:drone:task-runtime/v1",
	"events.emit:drone:task-runtime/request/v1",
	"events.off:drone:task-runtime/v1",
	"on:session_start",
	"on:session_tree",
	"events.on:drone:context-evicted",
	"on:session_tree",
];

const READ_TOOLS = [
	"tool:research_prepare_knowledge",
	"tool:research_topics",
	"tool:research_resume_topic",
	"tool:research_read_knowledge",
	"tool:research_restore_evidence",
	"tool:research_search_knowledge",
	"tool:research_check_answer",
	"tool:research_task_status",
	"tool:research_search_explainers",
	"tool:research_knowledge_status",
];

/** Returned to the full entry through the session handle, never registered by the interface. */
const WRITE_TOOLS = [
	"research_update_topic",
	"research_archive_topic",
	"research_maintain_knowledge",
	"research_delegate_knowledge",
	"research_archive_explainer",
	"research_propose_wiki_update",
];

const PUBLICATION = ["on:context", "on:message_end"];
const OBSERVERS = ["on:tool_result", "on:tool_execution_start", "on:tool_execution_end"];
const LIFECYCLE = ["on:message_start", "on:session_shutdown", "on:context"];

it("registers the read side in order and hands write tools and the review command back", async () => {
	const { pi, calls } = recordingPi();
	const session = createKnowledgeInterface(await dependencies(true)).registerKnowledgeInterface(pi);
	cleanup.push(() => session.dispose());
	expect(calls).toEqual([
		...BASE,
		...PUBLICATION,
		...OBSERVERS,
		...READ_TOOLS,
		"tool:research_wiki_review_status",
		...LIFECYCLE,
	]);
	expect(session.writeTools.map((tool) => tool.name)).toEqual(WRITE_TOOLS);
	expect(session.commands.map((command) => command.name)).toEqual(["obsidian-review"]);
	expect(Object.keys(session).sort()).toEqual([
		"beforeStart",
		"commands",
		"dispose",
		"setupCompleted",
		"withTurnBinding",
		"writeTools",
	]);
});

it("keeps only the session base when no Vault is available", async () => {
	const { pi, calls } = recordingPi();
	const session = createKnowledgeInterface(await dependencies(false)).registerKnowledgeInterface(pi);
	expect(calls).toEqual(BASE);
	expect(session.writeTools).toEqual([]);
	expect(Object.keys(session).sort()).toEqual([
		"beforeStart",
		"commands",
		"dispose",
		"setupCompleted",
		"withTurnBinding",
		"writeTools",
	]);
	await expect(session.beforeStart({}, {})).resolves.toEqual({});
	await expect(session.withTurnBinding({}, async () => "ran")).resolves.toBe("ran");
});
