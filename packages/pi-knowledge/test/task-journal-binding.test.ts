import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	createKnowledgeInterface,
	type KnowledgeInterfaceDependencies,
} from "../src/extension/internal-knowledge-extension.js";
import { CONTEXT_EVICTED_EVENT } from "../src/extension/knowledge-interface-session.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(readOnly = false) {
	const cwd = await mkdtemp(join(tmpdir(), "knowledge-task-binding-"));
	roots.push(cwd);
	const emitter = new EventEmitter();
	const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
	const tools = new Map<string, any>();
	const entries: any[] = [];
	const binding = { vaultId: "a".repeat(24), revision: 1, vault: cwd };
	const readKnowledgeBinding = async () => binding;
	const pi = {
		events: {
			on(name: string, callback: (...args: any[]) => void) {
				emitter.on(name, callback);
				return () => emitter.off(name, callback);
			},
			emit: (name: string, value: unknown) => emitter.emit(name, value),
		},
		on(name: string, callback: (...args: any[]) => unknown) {
			hooks.set(name, [...(hooks.get(name) ?? []), callback]);
		},
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand() {},
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
	};
	const service = {
		prepare: vi.fn(async () => ({
			navigation: [],
			ticket: "read-ticket",
			status: { coverage: "complete", problems: [] },
		})),
		check: vi.fn(async () => ({})),
		read: vi.fn(async () => ({
			path: "Library/note.md",
			hash: "b".repeat(64),
			text: "Synthetic evidence",
			startLine: 2,
			endLine: 2,
		})),
		request: async () => ({ outgoing: [], incoming: [] }),
	};
	const ui = Object.fromEntries(
		[
			"beginKnowledgeFlow",
			"invalidateKnowledgeUi",
			"noteKnowledgeOperation",
			"noteKnowledgeRead",
			"noteKnowledgeSearch",
			"notifyKnowledgeUi",
			"requestWikiReviewUi",
			"updateKnowledgeFlow",
		].map((name) => [name, vi.fn()]),
	);
	const knowledge = createKnowledgeInterface(
		{
			host: { deliveryContract: () => null },
			config: {
				knowledgeDirectory: () => cwd,
				readKnowledgeBinding,
				withKnowledgeBinding: async (_binding: unknown, run: () => unknown) => run(),
			},
			services: { getKnowledgeService: async () => service },
			delivery: {},
			specialists: { createKnowledgeSpecialists: () => ({ begin() {}, close: async () => {} }) },
			topics: { createTopicMemory: () => ({ scope: "test", list: async () => ({ topics: [] }) }) },
			ui,
			wiki: { listWikiProposals: async () => ({ items: [] }) },
		} as unknown as KnowledgeInterfaceDependencies,
		{},
	);
	const registration = knowledge.registerKnowledgeInterface(pi, { readOnly });
	const ctx = {
		cwd,
		signal: new AbortController().signal,
		sessionManager: { getSessionId: () => "session", getBranch: () => entries },
	};
	const emitHook = async (name: string) => {
		for (const handler of hooks.get(name) ?? []) await handler({}, ctx);
	};
	return { emitter, tools, entries, service, emitHook, ctx, registration };
}

it("does not register legacy drone:task-runtime or drone:acceptance-verifier listeners", async () => {
	const state = await fixture();
	try {
		expect(state.emitter.listenerCount("drone:task-runtime/v1")).toBe(0);
		expect(state.emitter.listenerCount("drone:task-runtime/request/v1")).toBe(0);
		expect(state.emitter.listenerCount("drone:acceptance-verifier/v1")).toBe(0);
		expect(state.emitter.listenerCount("drone:acceptance-verifier/request/v1")).toBe(0);
		expect(state.emitter.listenerCount("drone:context-evicted")).toBe(0);
		expect(state.emitter.listenerCount(CONTEXT_EVICTED_EVENT)).toBe(1);
		expect(state.tools.has("task_plan")).toBe(false);
		expect(state.tools.has("research_check_answer")).toBe(false);
		expect(state.tools.has("research_task_status")).toBe(false);
	} finally {
		await state.registration.dispose();
	}
	expect(state.emitter.listenerCount(CONTEXT_EVICTED_EVENT)).toBe(0);
});

it("recovers evicted read windows via pi-knowledge:host.context-evicted", async () => {
	const state = await fixture();
	try {
		const read = state.tools.get("knowledge_read");
		await read.execute("read-1", { path: "Library/note.md", start_line: 2 }, undefined, undefined, state.ctx);
		state.emitter.emit(CONTEXT_EVICTED_EVENT, { sessionId: "session", toolCallIds: ["read-1"] });
		await Promise.resolve();
		await read.execute("restore-1", { receipt_id: "read-1" }, undefined, undefined, state.ctx);
		expect(state.service.read).toHaveBeenCalledTimes(2);
	} finally {
		await state.registration.dispose();
	}
});

it("auto-prepares turns on demand for wiki, topic and withTurnBinding without calling research_prepare_knowledge first", async () => {
	const state = await fixture();
	try {
		const wikiTool = state.registration.writeTools.find((t) => t.name === "knowledge_wiki") as
			| { execute: (...args: unknown[]) => Promise<unknown> }
			| undefined;
		const topicTool = state.registration.writeTools.find((t) => t.name === "knowledge_topic") as
			| { execute: (...args: unknown[]) => Promise<unknown> }
			| undefined;
		if (!wikiTool || !topicTool) throw new Error("Expected knowledge_wiki and knowledge_topic write tools");
		await wikiTool.execute("w1", { action: "review_status" }, undefined, undefined, state.ctx);
		expect(state.service.prepare).toHaveBeenCalledOnce();
		await topicTool.execute("t1", { action: "list" }, undefined, undefined, state.ctx);
		await expect(state.registration.withTurnBinding(state.ctx, async () => "ok")).resolves.toBe("ok");
	} finally {
		await state.registration.dispose();
	}
});

it("a Pi 1.7 custom-message run keeps the current knowledge turn instead of resetting it", async () => {
	const state = await fixture();
	try {
		await state.registration.beforeStart({ messageType: "user", prompt: "查一下笔记" }, state.ctx);
		await expect(state.registration.beforeStart({ messageType: "custom" }, state.ctx)).resolves.toEqual({});
	} finally {
		await state.registration.dispose();
	}
});

it("rejects unsupported actions on knowledge_maintain and knowledge_wiki without triggering prepare", async () => {
	const state = await fixture();
	try {
		const maintainTool = state.registration.writeTools.find((t) => t.name === "knowledge_maintain") as
			| { execute: (...args: unknown[]) => Promise<unknown> }
			| undefined;
		const wikiTool = state.registration.writeTools.find((t) => t.name === "knowledge_wiki") as
			| { execute: (...args: unknown[]) => Promise<unknown> }
			| undefined;
		if (!maintainTool || !wikiTool) throw new Error("Expected knowledge_maintain and knowledge_wiki tools");
		await expect(
			maintainTool.execute("m-bad", { action: "unknown" }, undefined, undefined, state.ctx),
		).rejects.toThrow(/Unsupported knowledge_maintain action/i);
		await expect(
			wikiTool.execute("w-bad", { action: "unknown" }, undefined, undefined, state.ctx),
		).rejects.toThrow(/Unsupported knowledge_wiki action/i);
		expect(state.service.prepare).not.toHaveBeenCalled();
	} finally {
		await state.registration.dispose();
	}
});
