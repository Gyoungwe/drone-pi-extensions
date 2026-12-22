import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parseBotMarkdown } from "../src/definition.js";
import piBots from "../src/index.js";
import { registerChildContext, spawnChildSession } from "../src/runtime/child-session.js";
import { isReviewWriteBlocked } from "../src/runtime/guards.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import type { RunContext } from "../src/types.js";
import { createFakeHost } from "./fake-host.js";

const network = [
	"literature_search",
	"literature_fulltext",
	"research_search_sources",
	"research_read_source",
	"bio_db",
	"web_search",
	"fetch_content",
];

it("strips and blocks network tools without egress", () => {
	const bot = parseBotMarkdown(
		`---\nid: audit\ntools: read, ${network.join(", ")}\ncapabilities:\n  egress: false\n---\nAudit`,
		{ sourcePath: "audit.md", sourceKind: "user" },
	);
	expect(bot.tools).toEqual(["read"]);
	for (const name of network) {
		expect(isReviewWriteBlocked(name, undefined, { exec: true, egress: false })).toBeDefined();
	}
});

it.each([
	[false, true],
	[true, true],
	[true, false],
])("native ephemeral tools (egress=%s, research installed=%s)", async (egress, installed) => {
	const cwd = mkdtempSync(join(tmpdir(), "native-bee-"));
	const { pi, ctx } = createFakeHost({ cwd, sessionId: "parent" });
	piBots(pi);
	pi.getSettings = () => ({
		packages: [resolve("."), ...(installed ? [{ source: resolve("../pi-research") }] : [])],
	});
	const { bot } = buildEphemeralBotDefinition({
		ephemeralRole: {
			id: "auditor",
			name: "Auditor",
			brief: "Check results",
			capabilities: { exec: false, egress },
		},
		ctx,
	});
	try {
		const runCtx: RunContext = {
			runId: "bee",
			dispatchId: "bee",
			rootRunId: "root",
			sessionId: "child-bee",
			parentSessionId: "parent",
			botId: bot.id,
			bot,
			callChain: ["main", bot.id],
			depth: 1,
			round: 1,
			effectivePermission: "ask",
			parentHasUser: true,
			cwd,
			budget: { maxDepth: 3, maxTotalRuns: 12, maxParallelPerParent: 3, maxPairRounds: 2, maxTokens: 100000 },
		};
		registerChildContext(pi, ctx, bot, runCtx);
		const pending = spawnChildSession({ pi, ctx, agentDir: cwd, promptSegments: [], runCtx });
		if (!installed) {
			await expect(pending).rejects.toThrow(/web_search, fetch_content/);
			return;
		}
		const child = await pending;
		try {
			const expected = ["read", "grep", "find", "ls", "research_plan", "bot_report"];
			if (egress) expected.push("web_search", "fetch_content");
			expect(child.getActiveToolNames?.().sort()).toEqual(expected.sort());
		} finally {
			await child.dispose?.();
		}
	} finally {
		resetRuntimeStateForTests();
		rmSync(cwd, { recursive: true, force: true });
	}
});
