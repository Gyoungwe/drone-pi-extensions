import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseSwarmCommandArgs, registerSwarmCommand } from "../src/commands/swarm.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { createFakeHost, must } from "./fake-host.js";

const env = { root: "", agentDir: "", projectA: "", projectB: "", projectC: "" };

beforeEach(() => {
	// tmpdir() is a symlink on macOS (/var -> /private/var), which exercises canonical matching.
	env.root = mkdtempSync(join(tmpdir(), "i548-scope-"));
	env.agentDir = join(env.root, "agent");
	env.projectA = join(env.root, "project-a");
	env.projectB = join(env.root, "project-b");
	env.projectC = join(env.root, "project-c");
	for (const dir of [env.agentDir, env.projectA, env.projectB, env.projectC])
		mkdirSync(dir, { recursive: true });
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		const scheduler = new ResearchPlanScheduler({ db, now: () => 1_700_000_000_000 });
		const seed = (planId: string, projectDir?: string) =>
			scheduler.createPlan({
				planId,
				swarmId: `swarm-${planId}`,
				title: `Title ${planId}`,
				...(projectDir ? { projectDir } : {}),
				rootBudgetLimit: 100,
				tickets: [{ ticketId: "t1", kind: "task", title: "Step", botId: "analysis" }],
			});
		seed("plan-a", env.projectA);
		seed("plan-b", env.projectB);
		seed("plan-legacy");
	} finally {
		db.close();
	}
});

afterEach(() => {
	rmSync(env.root, { recursive: true, force: true });
});

async function runSwarm(cwd: string, args: string): Promise<string> {
	const host = createFakeHost({ cwd, sessionId: "sess-main" });
	registerSwarmCommand(host.pi, { agentDir: env.agentDir });
	await must(host.commands.get("swarm"), "/swarm command").handler(args, host.ctx);
	return host.notifications.map((n) => n.text).join("\n");
}

it("parses --all as a cross-project status request", () => {
	expect(parseSwarmCommandArgs("status --all")).toEqual({ kind: "status", allProjects: true });
	expect(parseSwarmCommandArgs("list --all-projects")).toEqual({ kind: "status", allProjects: true });
	expect(parseSwarmCommandArgs("status legacy-plan")).toEqual({ kind: "status", planId: "legacy-plan" });
	expect(parseSwarmCommandArgs("status plan-b --all")).toEqual({
		kind: "status",
		planId: "plan-b",
		allProjects: true,
	});
});

it("persists the canonical projectDir and leaves legacy plans without one", () => {
	const db = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(db.getPlan("plan-a")?.projectDir).toMatch(/project-a$/);
		expect(db.getPlan("plan-legacy")?.projectDir).toBeUndefined();
	} finally {
		db.close();
	}
});

it("scopes /swarm status to the cwd project plus legacy plans", async () => {
	const report = await runSwarm(env.projectA, "status");
	expect(report).toContain("plan-a");
	expect(report).toContain("plan-legacy");
	expect(report).not.toContain("plan-b");
	expect(await runSwarm(env.projectA, "status plan-b")).not.toContain("plan-b [");
});

it("lists every project with /swarm status --all", async () => {
	const report = await runSwarm(env.projectA, "status --all");
	for (const planId of ["plan-a", "plan-b", "plan-legacy"]) expect(report).toContain(planId);
});

it("shows another project's plan by id only with --all", async () => {
	expect(await runSwarm(env.projectA, "status plan-b")).not.toContain("plan-b [");
	const report = await runSwarm(env.projectA, "status plan-b --all");
	expect(report).toContain("plan-b [");
	expect(report).not.toContain("plan-a");
});

it("scopes the /swarm help active plan count the same way", async () => {
	const help = await runSwarm(env.projectA, "help");
	expect(help).toContain("只读查看当前项目的计划");
	expect(help).toContain("/swarm status --all");
	expect(help).toContain("按 planId 查看其他项目的计划需加 --all");
	expect(help).toContain("当前活跃研究计划数：2");
	expect(await runSwarm(env.projectB, "help")).toContain("当前活跃研究计划数：2");
	expect(await runSwarm(env.projectC, "help")).toContain("当前活跃研究计划数：1");
});
