import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { redactBoardSnapshot } from "../src/swarm/swarm-board-schema.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import type { BotDefinition, RunContext } from "../src/types.js";
import { createFakeHost, type FakeHost } from "./fake-host.js";

// Red-team regressions for Item #535 v2 blind-review isolation on the Swarm Board.
const tempDirs: string[] = [];

afterEach(() => {
	resetRuntimeStateForTests();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-bots-board-redteam-"));
	tempDirs.push(dir);
	return dir;
}

function registerChild(sessionId: string, botId: string): void {
	const bot: BotDefinition = {
		id: botId,
		idDerived: true,
		name: botId,
		description: botId,
		tools: ["read", "research_plan"],
		skills: [],
		extensions: [],
		mcpServers: [],
		memoryAccess: {},
		permission: "ask",
		calls: [],
		capabilities: { exec: false, egress: false },
		schedule: [],
		enabled: true,
		prompt: "test",
		sourceKind: "ephemeral",
		sourcePath: `ephemeral://${botId}`,
		sha256: "a".repeat(64),
		bundled: false,
		bundledVerified: false,
	};
	const runCtx: RunContext = {
		runId: `run-${botId}`,
		dispatchId: `disp-${botId}`,
		rootRunId: "root-1",
		sessionId,
		parentSessionId: "sess-main-1",
		botId,
		bot,
		callChain: ["main", botId],
		depth: 1,
		round: 1,
		effectivePermission: "ask",
		parentHasUser: true,
		cwd: process.cwd(),
		budget: { maxDepth: 3, maxTotalRuns: 12, maxParallelPerParent: 3, maxPairRounds: 2, maxTokens: 100000 },
	};
	getRuntimeState().runContexts.set(sessionId, runCtx);
}

const run = (tool: ToolDefinition, host: FakeHost, params: Record<string, unknown>) =>
	tool.execute("call", params, undefined, undefined, host.ctx);

async function seedBlindPlan(tool: ToolDefinition, host: FakeHost): Promise<void> {
	await run(tool, host, {
		action: "create",
		planId: "plan-rt",
		title: "Red team",
		tickets: [{ ticketId: "t1", kind: "task", title: "Produce" }],
	});
	await run(tool, host, {
		action: "claim",
		planId: "plan-rt",
		ticketId: "t1",
		claimerId: "assembler",
		attemptId: "a1",
	});
	await run(tool, host, {
		action: "submit_artifact",
		planId: "plan-rt",
		ticketId: "t1",
		artifacts: [{ path: "out/a.fa", sha256: "b".repeat(64) }],
		autoCreateBlindReview: true,
		reviewerBotId: "blind-verifier",
	});
}

async function withPlan(fn: (tool: ToolDefinition, host: FakeHost, dir: string) => Promise<void>) {
	const dir = makeTempDir();
	const db = openPlanDb({ dataDir: dir, backend: "sqlite" });
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1" });
	const tool = makeResearchPlanTool(host.pi, { db, projectDir: dir });
	try {
		await seedBlindPlan(tool, host);
		await fn(tool, host, dir);
	} finally {
		db.close();
	}
}

it("rejects post_board/spawn_member/update_member ticketIds that do not resolve (case/whitespace variants)", async () => {
	await withPlan(async (tool, host) => {
		await expect(
			run(tool, host, {
				action: "post_board",
				planId: "plan-rt",
				ticketId: "T1:BLIND_REVIEW",
				text: "draft leak attempt",
			}),
		).rejects.toThrow(/Ticket not found/i);
		await expect(
			run(tool, host, {
				action: "spawn_member",
				planId: "plan-rt",
				memberId: "rev-2",
				brief: "x",
				currentTicketId: "T1:blind_review",
				childSessionId: "secret-sess",
			}),
		).rejects.toThrow(/Ticket not found/i);
		await run(tool, host, { action: "spawn_member", planId: "plan-rt", memberId: "rev-3", brief: "x" });
		await expect(
			run(tool, host, {
				action: "update_member",
				planId: "plan-rt",
				memberId: "rev-3",
				currentTicketId: "t1:Blind_Review",
			}),
		).rejects.toThrow(/Ticket not found/i);
	});
});

it("forces an active blind reviewer's board posts to stay isolated even without ticketId", async () => {
	await withPlan(async (tool, host, dir) => {
		const reviewerHost = createFakeHost({ cwd: dir, sessionId: "sess-rev" });
		registerChild("sess-rev", "blind-verifier");
		await run(tool, reviewerHost, {
			action: "claim",
			planId: "plan-rt",
			ticketId: "t1:blind_review",
			attemptId: "a2",
		});
		const posted = await run(tool, reviewerHost, {
			action: "post_board",
			planId: "plan-rt",
			kind: "progress",
			text: "UNTAGGED_BLIND_DRAFT",
		});
		expect((posted.details as { post: { isolated?: boolean; ticketId?: string } }).post).toMatchObject({
			isolated: true,
			ticketId: "t1:blind_review",
		});
		await expect(
			run(tool, reviewerHost, {
				action: "post_board",
				planId: "plan-rt",
				ticketId: "t1",
				text: "LEAK_VIA_PUBLIC_TICKET",
			}),
		).rejects.toThrow(/blind/i);
		const board = await run(tool, host, { action: "read_board", planId: "plan-rt" });
		expect(JSON.stringify(board.details)).not.toContain("UNTAGGED_BLIND_DRAFT");
	});
});

it("redacts posts and childSessionId whose ticketId does not resolve (fail-closed read path)", () => {
	const now = "2026-12-17T00:00:00.000Z";
	const snap = redactBoardSnapshot(
		[
			{
				memberId: "rev",
				displayName: "Rev",
				roleSummary: "r",
				brief: "b",
				ephemeral: true,
				status: "working",
				capabilities: { exec: false, egress: false },
				currentTicketId: "T1:BLIND",
				childSessionId: "secret-sess",
				spawnedAt: now,
				updatedAt: now,
			},
		],
		[
			{
				seq: 1,
				planId: "p",
				authorId: "rev",
				targetIds: [],
				kind: "handoff",
				ticketId: "T1:BLIND",
				text: "ORPHAN_TICKET_DRAFT",
				createdAt: now,
			},
		],
		[],
	);
	expect(snap.posts).toEqual([]);
	expect(snap.redactedBoardPostCount).toBe(1);
	expect(snap.members[0]?.childSessionId).toBeUndefined();
});
