import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKnowledgeConfigApi, type KnowledgeBinding } from "../src/core/config.js";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import {
	classifyTopic,
	createTopicMemoryApi,
	legacyTopicRunHash,
	topicRunHash,
} from "../src/core/topic-memory.js";
import { localTopicMemoryStorage } from "../src/core/topic-memory-store.js";
import { writeTopicDocument } from "../src/core/topic-memory-write.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const a = { path: "Projects/alpha/a.md", hash: sha("a") };
const b = { path: "Projects/alpha/b.md", hash: sha("b") };
const c = { path: "Projects/alpha/c.md", hash: sha("c") };
const shared = { path: "Library/shared.md", hash: sha("shared") };
const foreign = { path: "Projects/beta/x.md", hash: sha("x") };

describe("topicRunHash", () => {
	it("changes when the content hash of any in-project source changes", () => {
		const base = topicRunHash("summary", [a, b, c], "alpha");
		for (const index of [0, 1, 2]) {
			const sources = [a, b, c].map((source, i) =>
				i === index ? { ...source, hash: sha("edited") } : source,
			);
			expect(topicRunHash("summary", sources, "alpha")).not.toBe(base);
		}
		expect(topicRunHash("summary", [a, b], "alpha")).not.toBe(topicRunHash("summary", [a], "alpha"));
	});

	it("ignores sources outside the caller's project wherever they appear", () => {
		const expected = topicRunHash("summary", [shared, a], "alpha");
		expect(topicRunHash("summary", [foreign, shared, a], "alpha")).toBe(expected);
		expect(topicRunHash("summary", [shared, foreign, a], "alpha")).toBe(expected);
	});

	it("does not depend on source order", () => {
		expect(topicRunHash("summary", [c, a, shared, b], "alpha")).toBe(
			topicRunHash("summary", [b, shared, a, c], "alpha"),
		);
	});

	it("keeps the legacy value for runs whose only project source comes first", () => {
		expect(legacyTopicRunHash("summary", [a, shared])).toBe(topicRunHash("summary", [a, shared], "alpha"));
		expect(legacyTopicRunHash("summary", [a, b])).toBe(legacyTopicRunHash("summary", [a]));
		expect(legacyTopicRunHash("summary", [a, b])).not.toBe(topicRunHash("summary", [a, b], "alpha"));
	});
});

describe("records written with the legacy run hash", () => {
	let root: string;
	const binding: KnowledgeBinding = {
		version: 1,
		vault: "/unused-vault",
		vaultId: "b".repeat(24),
		revision: 1,
		profile: "project",
		depositMode: "verified",
		subagentPolicy: "none",
		updatedAt: "2026-11-29T00:00:00.000Z",
	};
	beforeEach(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), "topic-run-hash-")));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("still treats a replay of the same run as a duplicate without writing again", async () => {
		const config = createKnowledgeConfigApi(undefined, join(root, "state"));
		const api = createTopicMemoryApi(
			createKnowledgeRuntimeHost(),
			localTopicMemoryStorage(config.knowledgeDirectory(), writeTopicDocument),
		);
		const memory = api.createTopicMemory({ binding, project: "alpha" });
		const run = { title: "Topic", summary: "summary", sources: [a, b] };
		const legacy = legacyTopicRunHash("summary", [a, b]);
		const current = topicRunHash("summary", [a, b], "alpha");
		const first = await memory.record({ ...run, runHash: legacy });
		expect(first.classification).toBe("new");
		const file = join(root, "state", binding.vaultId, "topic-memory", "alpha.json");
		const stored = await readFile(file, "utf8");
		expect(JSON.parse(stored).topics[0]).toMatchObject({ lastRunHash: legacy, recentRuns: [legacy] });

		const replay = await memory.record({ ...run, runHash: current, legacyRunHash: legacy });
		expect(replay).toMatchObject({ classification: "duplicate", changed: false, revision: first.revision });
		expect(await readFile(file, "utf8")).toBe(stored);
		expect((await memory.list("")).topics).toHaveLength(1);
	});

	it("writes only the corrected hash for new runs", async () => {
		const config = createKnowledgeConfigApi(undefined, join(root, "state"));
		const memory = createTopicMemoryApi(
			createKnowledgeRuntimeHost(),
			localTopicMemoryStorage(config.knowledgeDirectory(), writeTopicDocument),
		).createTopicMemory({
			binding,
			project: "alpha",
		});
		const current = topicRunHash("summary", [a, b], "alpha");
		const legacy = legacyTopicRunHash("summary", [a, b]);
		await memory.record({
			title: "Topic",
			summary: "summary",
			sources: [a, b],
			runHash: current,
			legacyRunHash: legacy,
		});
		const file = join(root, "state", binding.vaultId, "topic-memory", "alpha.json");
		const topic = JSON.parse(await readFile(file, "utf8")).topics[0];
		expect(topic).toMatchObject({ lastRunHash: current, recentRuns: [current] });
		expect(JSON.stringify(topic)).not.toContain(legacy);
		expect(topic).not.toHaveProperty("legacyRunHash");
	});

	it("classifies either stored value as the same run", () => {
		const existing = { lastRunHash: sha("other"), recentRuns: [sha("legacy")] };
		expect(classifyTopic(existing, { runHash: sha("new"), legacyRunHash: sha("legacy") })).toBe("duplicate");
		expect(classifyTopic(existing, { runHash: sha("new"), legacyRunHash: sha("unrelated") })).toBe(
			"additional",
		);
	});
});
