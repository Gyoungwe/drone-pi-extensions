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
	LOCAL_FIRST_GUIDANCE,
} from "../src/extension/internal-knowledge-extension.js";
import * as host from "../src/host.js";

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
	const owner: KnowledgeRuntime = createKnowledgeRuntime(
		createKnowledgeConfigApi(undefined, join(root, "state")),
		createKnowledgeRuntimeHost(),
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

const WRITE_TOOLS = [
	"tool:research_update_topic",
	"tool:research_archive_topic",
	"tool:research_maintain_knowledge",
	"tool:research_delegate_knowledge",
	"tool:research_archive_explainer",
	"tool:research_propose_wiki_update",
	"tool:research_wiki_review_status",
	"command:obsidian-review",
];

const PUBLICATION = ["on:context", "on:message_end"];
const OBSERVERS = ["on:tool_result", "on:tool_execution_start", "on:tool_execution_end"];
const LIFECYCLE = ["on:message_start", "on:session_shutdown", "on:context"];

it("registers the writable interface in the pre-split order", async () => {
	const { pi, calls } = recordingPi();
	const session = createKnowledgeInterface(await dependencies(true)).registerKnowledgeInterface(pi);
	cleanup.push(() => session.dispose());
	expect(calls).toEqual([...BASE, ...PUBLICATION, ...OBSERVERS, ...READ_TOOLS, ...WRITE_TOOLS, ...LIFECYCLE]);
	expect(Object.keys(session).sort()).toEqual([
		"beforeStart",
		"dispose",
		"setupCompleted",
		"withTurnBinding",
	]);
});

it("registers only read tools, the Wiki review status included, and no acceptance verifier for a read-only session", async () => {
	const { pi, calls } = recordingPi();
	const session = createKnowledgeInterface(await dependencies(true)).registerKnowledgeInterface(pi, {
		readOnly: true,
	});
	cleanup.push(() => session.dispose());
	expect(calls).toEqual([
		"on:session_start",
		"on:session_tree",
		"events.on:drone:context-evicted",
		"on:session_tree",
		...PUBLICATION,
		...OBSERVERS,
		...READ_TOOLS,
		// Only reads storage and the Vault, so a read-only session lists staged Wiki updates too.
		"tool:research_wiki_review_status",
		...LIFECYCLE,
	]);
});

it("keeps only the session base when no Vault is available", async () => {
	const { pi, calls } = recordingPi();
	const session = createKnowledgeInterface(await dependencies(false)).registerKnowledgeInterface(pi);
	expect(calls).toEqual(BASE);
	expect(Object.keys(session).sort()).toEqual([
		"beforeStart",
		"dispose",
		"setupCompleted",
		"withTurnBinding",
	]);
	await expect(session.beforeStart({}, {})).resolves.toEqual({});
	await expect(session.withTurnBinding({}, async () => "ran")).resolves.toBe("ran");
});

it("keeps the host entry's knowledge interface exports", () => {
	for (const name of [
		"configureKnowledgeExtensionHost",
		"createKnowledgeInterface",
		"registerKnowledgeInterface",
		"registerWikiReviewAcceptance",
		"KnowledgeService",
		"getKnowledgeService",
		"notifyKnowledgeChange",
		"closeKnowledgeServices",
		"createKnowledgeServicePool",
		"reviewDeliverable",
		"evaluateMetacognitivePublication",
	])
		expect(typeof (host as Record<string, unknown>)[name], name).toBe("function");
	expect(LOCAL_FIRST_GUIDANCE).toMatch(/^Knowledge loop: \(1\) search the local Vault first/);
	const acceptance = host.registerWikiReviewAcceptance();
	expect(acceptance.evidenceKind).toBe("wiki-applied");
	expect(acceptance.acknowledgeError.code).toBe("wiki-review-required");
});
