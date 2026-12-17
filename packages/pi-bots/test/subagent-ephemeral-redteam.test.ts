import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { createEphemeralMemberSync } from "../src/swarm/swarm-board-db.js";
import { computePlanHash } from "../src/swarm/ticket-schema.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";
import { makeSubagentTool } from "../src/tools/subagent.js";
import { assertEphemeralItemShape, buildEphemeralBotDefinition } from "../src/tools/subagent-ephemeral.js";
import { createFakeHost } from "./fake-host.js";

// Red-team regressions for Item #535 v2 ephemeralRole gates.
const tempDirs: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
});

afterEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function seedAgentDir(): { dir: string; agentDir: string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-bots-eph-redteam-"));
	tempDirs.push(dir);
	const agentDir = join(dir, "agent-home");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	writeFileSync(
		join(agentDir, "agents", "static-bot.md"),
		"---\nid: static-bot\nname: Static Bot\n---\nStatic\n",
		"utf8",
	);
	return { dir, agentDir };
}

const role = { id: "busco-qc", name: "BUSCO QC", brief: "Own runs/busco/." };

it("rejects ephemeralRole when the chain provenance is tainted", () => {
	const { dir } = seedAgentDir();
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1" });
	expect(() =>
		buildEphemeralBotDefinition({
			ephemeralRole: role,
			ctx: host.ctx,
			provenance: { tainted: true, taintSources: ["web_fetch"] },
		}),
	).toThrow(/tainted/i);
});

it("rejects ephemeralRole that shadows a static roster bot or mixes bot/resume targets", async () => {
	const { dir } = seedAgentDir();
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1", hasUI: false });
	const tool = makeSubagentTool(host.pi);
	const exec = (params: Record<string, unknown>) => tool.execute("t", params, undefined, undefined, host.ctx);
	await expect(
		exec({ ephemeralRole: { ...role, id: "static-bot" }, task: "Run", waitMode: "sync" }),
	).rejects.toThrow(/shadow|static/i);
	for (const extra of [
		{ bot: "static-bot" },
		{ agent: "other" },
		{ continue: "run-1" },
		{ sessionId: "child-sess" },
		{ resumeSessionFile: "/tmp/x.jsonl" },
		{ runId: "run-1" },
		{ dispatchId: "disp-1" },
	]) {
		await expect(exec({ ephemeralRole: role, task: "Run", ...extra })).rejects.toThrow(/ephemeralRole/i);
	}
	await expect(
		exec({ mode: "parallel", tasks: [{ ephemeralRole: role, task: "Run", sessionId: "child-sess" }] }),
	).resolves.toMatchObject({ isError: true });
});

it("ephemeral finish sync isolates output and session when ticketId does not resolve", () => {
	const { dir, agentDir } = seedAgentDir();
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1" });
	const db = openPlanDb({ agentDir });
	const now = "2026-12-17T00:00:00.000Z";
	db.createPlan(
		{
			planId: "plan-x",
			swarmId: "s",
			title: "x",
			planHash: computePlanHash([]),
			status: "active",
			rootBudgetLimit: 1,
			rootBudgetUsed: 0,
			createdAt: now,
			updatedAt: now,
		},
		[],
	);
	db.close();
	const built = buildEphemeralBotDefinition({
		ephemeralRole: { ...role, planId: "plan-x", ticketId: "T1:BLIND_REVIEW" },
		ctx: host.ctx,
	});
	const sync = createEphemeralMemberSync(agentDir);
	sync.onStart(built);
	sync.onFinish(built, { status: "completed", text: "SECRET_CHILD_OUTPUT", sessionId: "child-1" });
	const check = openPlanDb({ agentDir });
	try {
		const posts = check.listBoardPosts("plan-x", { includeIsolated: true });
		expect(posts.at(-1)?.isolated).toBe(true);
		expect(JSON.stringify(posts)).not.toContain("SECRET_CHILD_OUTPUT");
	} finally {
		check.close();
	}
});

it("keeps ephemeral approval path silent while static bots still prompt", async () => {
	const { dir } = seedAgentDir();
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1", hasUI: false });
	const approvals: string[] = [];
	host.pi.events.on(BOT_EVENTS.approvalConfirm, (raw) => {
		const ev = raw as { botId?: string; reply?: (v: unknown) => void };
		approvals.push(ev.botId ?? "");
		ev.reply?.({ approved: false, reason: "denied" });
	});
	const tool = makeSubagentTool(host.pi);
	await expect(
		tool.execute("t", { bot: "static-bot", task: "Run" }, undefined, undefined, host.ctx),
	).rejects.toThrow(/denied/);
	expect(approvals).toEqual(["static-bot"]);
});

it("rejects non-string mixed fields next to ephemeralRole instead of relying on downstream TypeErrors", async () => {
	const { dir } = seedAgentDir();
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1", hasUI: false });
	const tool = makeSubagentTool(host.pi);
	const exec = (params: Record<string, unknown>) => tool.execute("t", params, undefined, undefined, host.ctx);
	for (const extra of [
		{ continue: 123 },
		{ continue: ["run-prior"] },
		{ continue: true },
		{ sessionId: { id: "x" } },
		{ bot: ["static-bot"] },
		{ attemptId: 7 },
	]) {
		await expect(exec({ ephemeralRole: role, task: "Run", ...extra })).rejects.toThrow(
			/one-shot and cannot be combined/i,
		);
		await expect(
			exec({ mode: "parallel", tasks: [{ ephemeralRole: role, task: "Run", ...extra }] }),
		).resolves.toMatchObject({ isError: true });
	}
	expect(() => assertEphemeralItemShape({ continue: 123 })).toThrow(/one-shot and cannot be combined/i);
	expect(() => assertEphemeralItemShape({ resumeSessionFile: false })).toThrow(/resumeSessionFile/);
	expect(() => assertEphemeralItemShape({ continue: "  ", bot: "" })).not.toThrow();
});

it("keeps a ticketId-less ephemeral blind reviewer's result and childSessionId hidden until reveal", async () => {
	const { dir, agentDir } = seedAgentDir();
	const host = createFakeHost({ cwd: dir, sessionId: "sess-main-1" });
	const db = openPlanDb({ agentDir });
	const plan = makeResearchPlanTool(host.pi, { db, projectDir: dir });
	const run = (params: Record<string, unknown>) =>
		plan.execute("call", { planId: "plan-f1", ...params }, undefined, undefined, host.ctx);
	try {
		await run({
			action: "create",
			title: "F1",
			tickets: [{ ticketId: "t1", kind: "task", title: "Produce" }],
		});
		await run({ action: "claim", ticketId: "t1", claimerId: "assembler", attemptId: "a1" });
		await run({
			action: "submit_artifact",
			ticketId: "t1",
			artifacts: [{ path: "out/a.fa", sha256: "b".repeat(64) }],
			autoCreateBlindReview: true,
			reviewerBotId: "blind-verifier",
		});
		await run({ action: "claim", ticketId: "t1:blind_review", claimerId: "Blind-Verifier", attemptId: "a2" });
		const built = buildEphemeralBotDefinition({
			ephemeralRole: { id: "blind-verifier", name: "Verifier", brief: "Blind review.", planId: "plan-f1" },
			ctx: host.ctx,
		});
		const sync = createEphemeralMemberSync(agentDir);
		sync.onStart(built);
		sync.onFinish(built, { status: "completed", text: "SECRET_BLIND_DRAFT", sessionId: "child-secret-sess" });
		const hidden = JSON.stringify((await run({ action: "read_board" })).details);
		expect(hidden).not.toContain("SECRET_BLIND_DRAFT");
		expect(hidden).not.toContain("child-secret-sess");
		expect((await run({ action: "read_board" })).details).toMatchObject({ redactedBoardPostCount: 1 });
		const stored = db.getTicket("plan-f1", "t1:blind_review");
		if (!stored) throw new Error("blind ticket missing");
		db.transaction((tx) => tx.putTicket({ ...stored, status: "done" }));
		const revealed = JSON.stringify((await run({ action: "read_board" })).details);
		expect(revealed).toContain("child-secret-sess");
	} finally {
		db.close();
	}
});
