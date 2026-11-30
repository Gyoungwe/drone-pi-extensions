import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { legacyTopicRunHash, topicRunHash } from "../src/core/topic-memory.js";
import { memoryInput } from "../src/extension/knowledge-interface-delivery.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const a = { path: "Projects/alpha/a.md", hash: sha("a") };
const b = { path: "Projects/alpha/b.md", hash: sha("b") };
const foreign = { path: "Projects/beta/x.md", hash: sha("x") };

function input(project: string, deliveredSources: { path: string; hash: string }[]) {
	// Live shapes, filled in only as far as the type and memoryInput need.
	const session = { current: { query: "query", project }, activeTopic: null } as Parameters<
		typeof memoryInput
	>[0];
	const delivery = {
		event: {
			toolCallId: "call-1",
			toolName: "research_summarize_run",
			result: {
				details: {
					run: "Runs/run-1/summary.md",
					delivery_receipt: { sources: deliveredSources.map(({ path, hash }) => ({ path, sha256: hash })) },
				},
			},
		},
		ctx: {
			sessionId: "session-1",
			cwd: "/workspace/alpha",
			ui: { select: async () => undefined },
			sessionManager: { getBranch: () => [] },
		},
		args: { summary_markdown: "summary", result_slug: "slug" },
		evidence: {
			project,
			sources: [a, b].map((source) => ({
				...source,
				paperDois: [],
				startLine: 1,
				endLine: 2,
				excerptHash: sha("e"),
			})),
		},
		deliveredClaims: [],
		deliveredSources,
	} as Parameters<typeof memoryInput>[1];
	return memoryInput(session, delivery);
}

it("hashes the delivered sources in the session's project and carries the legacy hash for matching", () => {
	const delivered = [foreign, a, b];
	const record = input("alpha", delivered);
	expect(record.runHash).toBe(topicRunHash("summary", [a, b], "alpha"));
	expect(record.runHash).not.toBe(topicRunHash("summary", delivered));
	expect(record.legacyRunHash).toBe(legacyTopicRunHash("summary", delivered));
	expect(record.legacyRunHash).not.toBe(record.runHash);
	expect(input("beta", delivered).runHash).toBe(topicRunHash("summary", [foreign], "beta"));
});
