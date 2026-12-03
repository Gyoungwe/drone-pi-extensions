import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { READ_TOPIC, REVIEW_TOPIC, TIDY_TOPIC } from "../src/extension/topic-request.js";
import piKnowledge from "../src/index.js";
import piKnowledgeReadOnly from "../src/index.readonly.js";

const state = { root: "" };
beforeEach(async () => {
	state.root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-topics-")));
	await mkdir(join(state.root, "Vault"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(state.root, "agent"));
	vi.stubEnv("PI_KNOWLEDGE_DIR", join(state.root, "Vault"));
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(state.root, { recursive: true, force: true });
});

function host(entries: ((pi: never) => void)[]) {
	const events = createEventBus();
	const hooks: [string, (event: unknown, ctx: unknown) => unknown][] = [];
	const pi = {
		events,
		getSettings: () => ({}),
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => hooks.push([name, handler]),
		registerTool: () => undefined,
		registerCommand: () => undefined,
		appendEntry: () => undefined,
		sendMessage: () => undefined,
	};
	for (const entry of entries) entry(pi as never);
	const ctx = {
		cwd: state.root,
		sessionManager: { getSessionId: () => "topics", getBranch: () => [] },
		ui: { notify: () => undefined },
	};
	return {
		ask(topic: string, payload: Record<string, unknown>) {
			const replies: Promise<unknown>[] = [];
			events.emit(topic, { ...payload, reply: (value: Promise<unknown>) => replies.push(value) });
			return replies;
		},
		async shutdown() {
			for (const [name, handler] of hooks) if (name === "session_shutdown") await handler({}, ctx);
		},
	};
}

it("answers pi-knowledge:read with the binding and refuses unknown queries and versions", async () => {
	const pi = host([piKnowledgeReadOnly]);
	try {
		const [binding] = pi.ask(READ_TOPIC, { v: 1, query: "binding" });
		expect(await binding).toMatchObject({
			v: 1,
			query: "binding",
			result: { vault: join(state.root, "Vault") },
		});
		const [history] = pi.ask(READ_TOPIC, {
			v: 1,
			query: "reviewHistory",
			input: { revision: ((await binding) as { result: { revision: number } }).result.revision },
			cwd: state.root,
		});
		expect(await history).toMatchObject({ result: { items: [] } });
		await expect(pi.ask(READ_TOPIC, { v: 1, query: "deleteEverything" })[0]).rejects.toThrow("Unknown");
		expect(pi.ask(READ_TOPIC, { v: 2, query: "binding" })).toEqual([]);
		// Writes are not read queries, and the read-only entry alone answers no write topic.
		await expect(pi.ask(READ_TOPIC, { v: 1, query: "review.apply" })[0]).rejects.toThrow("Unknown");
		expect(pi.ask(REVIEW_TOPIC, { v: 1, action: "apply", input: {} })).toEqual([]);
	} finally {
		await pi.shutdown();
	}
});

it("runs host review and tidy writes through the full entry on the shared session", async () => {
	const pi = host([piKnowledge, piKnowledgeReadOnly]);
	try {
		const binding = (await pi.ask(READ_TOPIC, { v: 1, query: "binding" })[0]) as {
			result: { revision: number };
		};
		const [undo] = pi.ask(REVIEW_TOPIC, {
			v: 1,
			action: "undo",
			input: {
				revision: binding.result.revision,
				id: "00000000-0000-4000-8000-000000000000",
				expectedHash: "0".repeat(64),
			},
			cwd: state.root,
		});
		await expect(undo).rejects.toThrow();
		await expect(undo).rejects.not.toThrow("Unknown host write");
		await expect(pi.ask(TIDY_TOPIC, { v: 1, action: "plans", input: {} })[0]).rejects.toThrow(
			"Unknown host write",
		);
	} finally {
		await pi.shutdown();
	}
});
