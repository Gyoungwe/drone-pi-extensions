import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createKnowledgeConfigApi } from "../src/core/config.js";
import { createKnowledgeRuntime, type KnowledgeRuntime } from "../src/core/knowledge-runtime.js";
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
	const entries: Array<{ customType: string; data: unknown }> = [];
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const pi = {
		on: (name: string, handler: (event: never, ctx: never) => unknown) => {
			calls.push(`on:${name}`);
			handlers.set(name, handler);
		},
		registerTool: (tool: { name: string }) => calls.push(`tool:${tool.name}`),
		registerCommand: (name: string) => calls.push(`command:${name}`),
		appendEntry: (customType: string, data: unknown) => {
			calls.push("appendEntry");
			entries.push({ customType, data });
		},
		sendMessage: () => calls.push("sendMessage"),
		events: {
			on: (name: string) => {
				calls.push(`events.on:${name}`);
				return () => calls.push(`events.off:${name}`);
			},
			emit: (name: string) => calls.push(`events.emit:${name}`),
		},
	};
	return { pi, calls, entries, handlers };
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
		delivery: owner.delivery,
		specialists: owner.specialistTools,
		topics: owner.topics,
		ui: owner.ui,
		wiki: owner.wiki,
	};
}

const BASE = ["events.on:pi-knowledge:host.context-evicted", "on:session_tree", "on:session_shutdown"];

const READ_TOOLS = [
	"tool:research_prepare_knowledge",
	"tool:research_topics",
	"tool:research_resume_topic",
	"tool:research_read_knowledge",
	"tool:research_restore_evidence",
	"tool:research_search_knowledge",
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

const OBSERVERS = ["on:tool_result", "on:tool_execution_start", "on:tool_execution_end"];
const LIFECYCLE = ["on:message_start", "on:session_shutdown", "on:context"];

it("registers the read side in order and hands write tools and the review command back", async () => {
	const { pi, calls } = recordingPi();
	const session = createKnowledgeInterface(await dependencies(true)).registerKnowledgeInterface(pi);
	cleanup.push(() => session.dispose());
	expect(calls).toEqual([
		...BASE,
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

it("records a redacted navigation error when a knowledge turn has no bound Vault", async () => {
	const { pi, entries, handlers } = recordingPi();
	const session = createKnowledgeInterface(await dependencies(true)).registerKnowledgeInterface(pi);
	cleanup.push(() => session.dispose());
	const context = {
		cwd: "/tmp/knowledge-navigation-test",
		sessionId: "navigation-test",
		sessionManager: {
			getSessionId: () => "navigation-test",
			getBranch: () => [{ type: "message", message: { role: "user", content: "查文献" } }],
		},
	} as Parameters<typeof session.beforeStart>[1];

	const result = await session.beforeStart({ messageType: "user", prompt: "查文献" }, context);
	const onContext = handlers.get("context");
	if (!onContext) throw new Error("Context hook was not registered");
	const contextual = (await onContext(
		{ messages: [{ role: "user", content: "查文献" }] } as never,
		context as never,
	)) as { messages?: { customType?: string; details?: unknown }[] } | undefined;

	expect(entries).toEqual([
		{
			customType: "drone-knowledge-navigation",
			data: { v: 1, status: "error", errorKind: "vault_unavailable" },
		},
	]);
	expect(result).not.toHaveProperty("message");
	expect(
		contextual?.messages?.find((message) => message.customType === "drone-knowledge-navigation")?.details,
	).toEqual({
		v: 1,
		status: "error",
		errorKind: "vault_unavailable",
	});
});

it("adopts the route message after before_agent_start and filters a local false positive", async () => {
	const positive = recordingPi();
	const session = createKnowledgeInterface(await dependencies(true)).registerKnowledgeInterface(positive.pi);
	cleanup.push(() => session.dispose());
	const context = {
		cwd: "/tmp/knowledge-navigation-test",
		sessionId: "navigation-test",
		sessionManager: {
			getSessionId: () => "navigation-test",
			getBranch: () => [{ type: "message", message: { role: "user", content: "Find the orchid record" } }],
		},
	} as Parameters<typeof session.beforeStart>[1];
	const start = await session.beforeStart({ messageType: "user", prompt: "Find the orchid record" }, context);
	const onContext = positive.handlers.get("context");
	if (!onContext) throw new Error("Context hook was not registered");
	const adopted = (await onContext(
		{
			messages: [
				{ role: "user", content: "Find the orchid record" },
				{
					role: "custom",
					customType: "drone-route-hint",
					details: { domains: ["knowledge-base"] },
				},
			],
		} as never,
		context as never,
	)) as { messages?: { customType?: string; details?: unknown }[] } | undefined;
	expect(adopted?.messages?.some((message) => message.customType === "drone-knowledge-navigation")).toBe(
		true,
	);
	expect(positive.entries.at(-1)?.data).toEqual({ v: 1, status: "error", errorKind: "vault_unavailable" });
	expect(start).not.toHaveProperty("message");
});

it("suppresses local false positives for an explicit no-knowledge route", async () => {
	const negative = recordingPi();
	const negativeSession = createKnowledgeInterface(await dependencies(true)).registerKnowledgeInterface(
		negative.pi,
	);
	cleanup.push(() => negativeSession.dispose());
	const localPrompt = "Search the literature";
	const negativeContext = {
		cwd: "/tmp/knowledge-navigation-test",
		sessionId: "navigation-test",
		sessionManager: {
			getSessionId: () => "navigation-test",
			getBranch: () => [{ type: "message", message: { role: "user", content: localPrompt } }],
		},
	} as Parameters<typeof negativeSession.beforeStart>[1];
	const falsePositive = await negativeSession.beforeStart(
		{ messageType: "user", prompt: localPrompt },
		negativeContext,
	);
	expect(falsePositive).not.toHaveProperty("guidance");
	const negativeOnContext = negative.handlers.get("context");
	if (!negativeOnContext) throw new Error("Context hook was not registered");
	const suppressed = (await negativeOnContext(
		{
			messages: [
				{ role: "user", content: localPrompt },
				{
					role: "custom",
					customType: "drone-route-hint",
					details: { domains: ["literature-web"] },
				},
				...("message" in falsePositive ? [falsePositive.message] : []),
			],
		} as never,
		negativeContext as never,
	)) as { messages?: { customType?: string }[] } | undefined;
	expect(suppressed?.messages?.some((message) => message.customType === "drone-knowledge-navigation")).toBe(
		false,
	);
	expect(negative.entries).toEqual([]);
	const laterContext = (await negativeOnContext(
		{ messages: [{ role: "user", content: localPrompt }] } as never,
		negativeContext as never,
	)) as { messages?: { customType?: string }[] } | undefined;
	expect(laterContext?.messages?.some((message) => message.customType === "drone-knowledge-navigation")).toBe(
		false,
	);
	expect(negative.entries).toEqual([]);
});
