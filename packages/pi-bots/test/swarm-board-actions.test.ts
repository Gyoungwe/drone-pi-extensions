import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { registerSwarmCommand } from "../src/commands/swarm.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import type {
	ResearchSwarmBoardPostRecord,
	ResearchSwarmMemberSnapshot,
} from "../src/swarm/swarm-board-schema.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import type { BotDefinition, RunContext } from "../src/types.js";
import { createFakeHost, type FakeHost, must } from "./fake-host.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-bots-board-actions-"));
	tempDirs.push(dir);
	return dir;
}

function makeFakeBot(id: string, exec: boolean, egress: boolean): BotDefinition {
	return {
		id,
		idDerived: true,
		name: id,
		description: id,
		tools: ["read", "research_plan"],
		skills: [],
		extensions: [],
		mcpServers: [],
		memoryAccess: {},
		permission: "ask",
		calls: [],
		capabilities: { exec, egress },
		schedule: [],
		enabled: true,
		prompt: "test",
		sourceKind: "ephemeral",
		sourcePath: `ephemeral://${id}`,
		sha256: "a".repeat(64),
		bundled: false,
		bundledVerified: false,
	};
}

function registerChildRun(
	sessionId: string,
	botId: string,
	options: { exec?: boolean; egress?: boolean; tainted?: boolean; taintSources?: string[] } = {},
): void {
	const bot = makeFakeBot(botId, options.exec ?? true, options.egress ?? true);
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
		...(options.tainted ? { tainted: true, taintSources: options.taintSources ?? ["web_fetch"] } : {}),
	};
	getRuntimeState().runContexts.set(sessionId, runCtx);
}

const execTool = (tool: ToolDefinition, host: FakeHost, id: string, params: Record<string, unknown>) =>
	tool.execute(id, params, undefined, undefined, host.ctx);

async function createBlindPlanAndReviewer(tool: ToolDefinition, host: FakeHost): Promise<void> {
	await execTool(tool, host, "c1", {
		action: "create",
		planId: "plan-blind",
		title: "Blind Isolation Plan",
		tickets: [{ ticketId: "t1", kind: "task", title: "Produce assembly" }],
	});
	await execTool(tool, host, "c2", {
		action: "claim",
		planId: "plan-blind",
		ticketId: "t1",
		claimerId: "assembler",
		attemptId: "att-1",
	});
	await execTool(tool, host, "c3", {
		action: "submit_artifact",
		planId: "plan-blind",
		ticketId: "t1",
		artifacts: [{ path: "out/assembly.fa", sha256: "b".repeat(64) }],
		autoCreateBlindReview: true,
		reviewerBotId: "blind-verifier",
	});
	await execTool(tool, host, "c4", {
		action: "spawn_member",
		planId: "plan-blind",
		memberId: "blind-verifier",
		displayName: "Blind Verifier",
		roleSummary: "Independent read-only reviewer",
		brief: "Review assembly independently.",
		capabilities: { exec: false, egress: false },
		currentTicketId: "t1:blind_review",
		childSessionId: "secret-child-sess-999",
	});
}

it("keeps committed creation successful when the milestone fails", async () => {
	const dir = makeTempDir();
	const db = openPlanDb({ dataDir: dir, backend: "sqlite" });
	const host = createFakeHost({ cwd: dir, sessionId: "parent" });
	db.appendBoardPost = () => {
		throw new Error("board unavailable");
	};
	try {
		const result = await execTool(makeResearchPlanTool(host.pi, { db }), host, "create", {
			action: "create",
			planId: "committed",
			title: "Committed",
			tickets: [{ ticketId: "task", kind: "task", title: "Produce" }],
		});
		expect(result.details).toMatchObject({ boardPostError: "board unavailable" });
		expect(db.getPlan("committed")).toBeDefined();
	} finally {
		db.close();
	}
});

async function postBlindDrafts(tool: ToolDefinition, dir: string): Promise<FakeHost> {
	const reviewerHost = createFakeHost({ cwd: dir, sessionId: "secret-child-sess-999" });
	registerChildRun("secret-child-sess-999", "blind-verifier", { exec: false, egress: false });
	await execTool(tool, reviewerHost, "c5", {
		action: "claim",
		planId: "plan-blind",
		ticketId: "t1:blind_review",
		attemptId: "att-rev",
	});
	await execTool(tool, reviewerHost, "c6", {
		action: "post_board",
		planId: "plan-blind",
		kind: "review",
		ticketId: "t1:blind_review",
		text: "SECRET_BLIND_CRITIQUE_TOKEN",
	});
	// Orphan isolated post from a non-reviewer child stays hidden forever (fail-closed); an active
	// blind reviewer's untagged posts are instead scoped to its blind ticket (red-team fix #535).
	const assemblerHost = createFakeHost({ cwd: dir, sessionId: "sess-assembler" });
	registerChildRun("sess-assembler", "assembler", { exec: false, egress: false });
	await execTool(tool, assemblerHost, "c7", {
		action: "post_board",
		planId: "plan-blind",
		kind: "review",
		isolated: true,
		text: "ORPHAN_ISOLATED_SECRET",
	});
	return reviewerHost;
}

afterEach(() => {
	resetRuntimeStateForTests();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("enforces slug validation, sanitization, and spawn_member fail-closed rules", async () => {
	const dir = makeTempDir();
	const db = openPlanDb({ dataDir: dir, backend: "sqlite" });
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1" });
	const tool = makeResearchPlanTool(host.pi, { db, projectDir: dir });
	try {
		await execTool(tool, host, "c1", {
			action: "create",
			planId: "plan-sec",
			title: "Security Board Plan",
			tickets: [{ ticketId: "t1", kind: "task", title: "Run QC" }],
		});
		const badIds = [
			"all",
			"main",
			"coordinator",
			"system",
			"root",
			"user",
			"assistant",
			"Bad_ID",
			"a".repeat(25),
		];
		for (const badId of badIds) {
			await expect(
				execTool(tool, host, "c-bad", {
					action: "spawn_member",
					planId: "plan-sec",
					memberId: badId,
					brief: "w",
				}),
			).rejects.toThrow(/Invalid swarm memberId/i);
		}
		const spawned = await execTool(tool, host, "c2", {
			action: "spawn_member",
			planId: "plan-sec",
			memberId: "busco-qc",
			displayName: "BUSCO\u202e QC",
			roleSummary: "Assembly\u0007 QC",
			brief: "Own runs/qc/\n```bash\nrm -rf /\n```",
			capabilities: { exec: true, egress: false },
		});
		const spawnedDetails = spawned.details as { member: ResearchSwarmMemberSnapshot };
		expect(spawnedDetails.member.displayName).toBe("BUSCO QC");
		expect(spawnedDetails.member.brief).not.toContain("```");
		expect(spawnedDetails.member.capabilities).toEqual({ exec: true, egress: false });
	} finally {
		db.close();
	}
});

async function seedSecPlanWithWorker(tool: ToolDefinition, host: FakeHost): Promise<void> {
	await execTool(tool, host, "c1", {
		action: "create",
		planId: "plan-sec",
		title: "Sec",
		tickets: [{ ticketId: "t1", kind: "task", title: "QC", botId: "busco-qc" }],
	});
	await execTool(tool, host, "c2", {
		action: "spawn_member",
		planId: "plan-sec",
		memberId: "busco-qc",
		brief: "Own runs/qc/",
	});
}

it("blocks child/tainted spawn_member, authorId spoofing, and cross-member updates", async () => {
	const dir = makeTempDir();
	const db = openPlanDb({ dataDir: dir, backend: "sqlite" });
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1" });
	const tool = makeResearchPlanTool(host.pi, { db, projectDir: dir });
	try {
		await seedSecPlanWithWorker(tool, host);
		const childHost = createFakeHost({ cwd: dir, sessionId: "sess-child-busco" });
		registerChildRun("sess-child-busco", "busco-qc", { exec: true, egress: false });
		await expect(
			execTool(tool, childHost, "c3", {
				action: "spawn_member",
				planId: "plan-sec",
				memberId: "rogue-bot",
				brief: "x",
			}),
		).rejects.toThrow(/Blocked/i);
		await expect(
			execTool(tool, childHost, "c4", {
				action: "post_board",
				planId: "plan-sec",
				authorId: "coordinator",
				kind: "progress",
				text: "spoof",
			}),
		).rejects.toThrow(/spoof/i);
		await expect(
			execTool(tool, childHost, "c5", {
				action: "update_member",
				planId: "plan-sec",
				memberId: "other-bot",
				status: "done",
			}),
		).rejects.toThrow(/Blocked/i);
		const updated = await execTool(tool, childHost, "c6", {
			action: "update_member",
			planId: "plan-sec",
			status: "working",
			currentTicketId: "t1",
		});
		expect((updated.details as { member: ResearchSwarmMemberSnapshot }).member.status).toBe("working");
		const posted = await execTool(tool, childHost, "c7", {
			action: "post_board",
			planId: "plan-sec",
			kind: "progress",
			text: "Running BUSCO v5",
		});
		expect((posted.details as { post: ResearchSwarmBoardPostRecord }).post.authorId).toBe("busco-qc");
		const taintedHost = createFakeHost({ cwd: dir, sessionId: "sess-tainted" });
		registerChildRun("sess-tainted", "downloader", { exec: true, egress: true, tainted: true });
		await expect(
			execTool(tool, taintedHost, "c8", {
				action: "spawn_member",
				planId: "plan-sec",
				memberId: "extra-1",
				brief: "x",
			}),
		).rejects.toThrow(/Blocked/i);
	} finally {
		db.close();
	}
});

it("hides isolated blind_review posts & childSessionId until approved, in read_board and /swarm status", async () => {
	const dir = makeTempDir();
	const db = openPlanDb({ dataDir: dir, backend: "sqlite" });
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1" });
	const tool = makeResearchPlanTool(host.pi, { db, projectDir: dir });
	registerSwarmCommand(host.pi, { db });
	try {
		await createBlindPlanAndReviewer(tool, host);
		const reviewerHost = await postBlindDrafts(tool, dir);
		const coordRead = await execTool(tool, host, "c8", { action: "read_board", planId: "plan-blind" });
		const coordDetails = coordRead.details as {
			members: ResearchSwarmMemberSnapshot[];
			posts: ResearchSwarmBoardPostRecord[];
			redactedBoardPostCount: number;
		};
		expect(JSON.stringify(coordDetails.posts)).not.toContain("SECRET_BLIND_CRITIQUE_TOKEN");
		expect(JSON.stringify(coordDetails.posts)).not.toContain("ORPHAN_ISOLATED_SECRET");
		expect(coordDetails.redactedBoardPostCount).toBe(3);
		expect(coordDetails.members.find((m) => m.memberId === "blind-verifier")?.childSessionId).toBeUndefined();

		await must(host.commands.get("swarm")).handler("status plan-blind", host.ctx as never);
		const statusText = host.notifications.at(-1)?.text ?? "";
		expect(statusText).toContain("动态成员: 1");
		expect(statusText).toContain("已脱敏盲审帖=3");
		expect(statusText).not.toContain("SECRET_BLIND_CRITIQUE_TOKEN");

		const revRead = await execTool(tool, reviewerHost, "c9", { action: "read_board", planId: "plan-blind" });
		expect(JSON.stringify((revRead.details as { posts: ResearchSwarmBoardPostRecord[] }).posts)).toContain(
			"SECRET_BLIND_CRITIQUE_TOKEN",
		);
		expect((revRead.details as { redactedBoardPostCount: number }).redactedBoardPostCount).toBe(1);

		await execTool(tool, reviewerHost, "c10", {
			action: "submit_review",
			planId: "plan-blind",
			ticketId: "t1:blind_review",
			verdict: "approve",
			summary: "Verified.",
		});
		const afterReveal = await execTool(tool, host, "c11", { action: "read_board", planId: "plan-blind" });
		const afterDetails = afterReveal.details as {
			posts: ResearchSwarmBoardPostRecord[];
			redactedBoardPostCount: number;
		};
		expect(JSON.stringify(afterDetails.posts)).toContain("SECRET_BLIND_CRITIQUE_TOKEN");
		expect(JSON.stringify(afterDetails.posts)).not.toContain("ORPHAN_ISOLATED_SECRET");
		expect(afterDetails.redactedBoardPostCount).toBe(1);
	} finally {
		db.close();
	}
});
