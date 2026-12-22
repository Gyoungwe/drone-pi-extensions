import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { vi } from "vitest";
import { parseBotMarkdown } from "../../src/definition.js";
import { getRuntimeState } from "../../src/runtime/state.js";
import type { PlanDb } from "../../src/swarm/plan-db.js";
import type { ParameterCard } from "../../src/swarm/ticket-schema.js";
import {
	makeResearchPlanTool,
	PLAN_FREEZE_EVENT_TOPIC,
	PLAN_HUMAN_CONFIRM_EVENT_TOPIC,
} from "../../src/swarm/tools.js";
import { DEFAULT_RUN_BUDGET } from "../../src/types.js";

export const VALID_CARD: ParameterCard = {
	cardId: "card-sec-1",
	studyId: "pbmc_sec",
	domain: "scrna",
	parameters: [
		{
			name: "resolution",
			paperValue: 0.8,
			selectedValue: 0.8,
			diffReasonCode: "match",
			excerpt: { sourcePath: "papers/pbmc.pdf", page: 2 },
		},
	],
};

export function createTempDirManager() {
	const tempDirs: string[] = [];
	return {
		mkTempDir(prefix: string): string {
			const dir = mkdtempSync(join(tmpdir(), prefix));
			tempDirs.push(dir);
			return dir;
		},
		cleanup(): void {
			while (tempDirs.length > 0) {
				const dir = tempDirs.pop();
				if (dir) rmSync(dir, { recursive: true, force: true });
			}
		},
	};
}

export function makeFakePi(options: { humanApproved?: boolean } = {}) {
	return {
		events: {
			emit: (topic: string, payload: Record<string, unknown>) => {
				if (topic === PLAN_FREEZE_EVENT_TOPIC) {
					(payload.reply as (val: unknown) => void)({
						planId: String(payload.planId ?? "plan-1"),
						planPath: ".pi/plans/pbmc_sec/card-sec-1.frozen.json",
						planSha256: sha256Hex("frozen-plan-sec"),
					});
				}
				if (topic === PLAN_HUMAN_CONFIRM_EVENT_TOPIC && options.humanApproved !== undefined) {
					(payload.reply as (val: unknown) => void)({
						approved: options.humanApproved,
						approvedBy: "verified-owner",
					});
				}
			},
			on: vi.fn(() => () => undefined),
		},
		registerTool: vi.fn(),
		getAllTools: () => [],
		on: vi.fn(),
	};
}

export function makeMainCtx(sessionId: string, confirmed = true) {
	return {
		hasUI: true,
		ui: { confirm: vi.fn(async () => confirmed) },
		sessionManager: { getSessionId: () => sessionId },
	};
}

export function registerTestSessions() {
	const state = getRuntimeState();
	const dummyBot = parseBotMarkdown(
		"---\nid: lit\ntools: read\ncapabilities:\n  exec: true\n  egress: true\n---\nLit bot",
		{
			sourcePath: "/tmp/lit.md",
			sourceKind: "user",
		},
	);
	const taintedRunCtx = {
		runId: "r1",
		dispatchId: "d1",
		rootRunId: "root1",
		sessionId: "child-tainted",
		parentSessionId: "main-sess",
		botId: "lit",
		bot: dummyBot,
		callChain: ["main", "lit"],
		depth: 1,
		round: 1,
		effectivePermission: "ask" as const,
		parentHasUser: true,
		cwd: "/tmp",
		budget: DEFAULT_RUN_BUDGET,
		tainted: true,
		taintSources: ["pdf:evil"],
	};
	state.runContexts.set("child-tainted", taintedRunCtx);
	state.runContexts.set("child-clean", {
		...taintedRunCtx,
		sessionId: "child-clean",
		botId: "peer-child",
		tainted: false,
		taintSources: [],
	});
	state.sessionIdentities.set("readonly-sess", { botId: "review", isChild: false });
}

export async function setupParkedAuthPlan(db: PlanDb) {
	const tool = makeResearchPlanTool(makeFakePi() as never, { db });
	const mainCtx = makeMainCtx("main-sess", true);
	const exec = (id: string, params: Record<string, unknown>, ctx: unknown = mainCtx) =>
		tool.execute(id, params, undefined, undefined, ctx as never);
	const execHeadless = (id: string, params: Record<string, unknown>) =>
		tool.execute(id, params, undefined, undefined, undefined as never);
	await exec("c1", {
		action: "create",
		planId: "plan-auth",
		title: "Auth test",
		rootBudgetLimit: 5000,
		tickets: [
			{
				ticketId: "T1",
				kind: "task",
				title: "Lit",
				tainted: true,
				taintSources: ["pdf:evil"],
				blindVisibility: "isolated",
			},
			{ ticketId: "T2", kind: "param_card", title: "Card", deps: ["T1"] },
			{ ticketId: "T3", kind: "task", title: "Compute", deps: ["T2"] },
		],
	});
	await exec("c2", {
		action: "claim",
		planId: "plan-auth",
		ticketId: "T1",
		claimerId: "lit",
		attemptId: "a1",
	});
	await exec("c3", {
		action: "submit_artifact",
		planId: "plan-auth",
		ticketId: "T1",
		artifacts: [{ path: "lit.json", sha256: sha256Hex("lit") }],
	});
	await exec("c4", {
		action: "claim",
		planId: "plan-auth",
		ticketId: "T2",
		claimerId: "coord",
		attemptId: "a1",
	});
	await exec("c5", { action: "submit_param_card", planId: "plan-auth", ticketId: "T2", card: VALID_CARD });
	registerTestSessions();
	return { tool, mainCtx, exec, execHeadless };
}
