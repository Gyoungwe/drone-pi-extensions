import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { afterEach, expect, it } from "vitest";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import {
	createTempDirManager,
	makeMainCtx,
	setupParkedAuthPlan,
	VALID_CARD,
} from "./helpers/p1-security-fixtures.js";

const dirs = createTempDirManager();
const mkTempDir = (prefix: string) => dirs.mkTempDir(prefix);
afterEach(() => {
	resetRuntimeStateForTests();
	dirs.cleanup();
});

it("forcibly injects session taint on submit_artifact, submit_param_card, and ask_question", async () => {
	const db = openPlanDb({ dataDir: mkTempDir("pi-bots-taint-inject-") });
	try {
		const { exec } = await setupParkedAuthPlan(db);
		await exec("p2", {
			action: "create",
			planId: "plan-taint-inject",
			title: "Inject",
			tickets: [
				{ ticketId: "A1", kind: "task", title: "Own task", botId: "lit" },
				{ ticketId: "A2", kind: "param_card", title: "Own card", botId: "lit" },
			],
		});
		await exec("p2-c1", {
			action: "claim",
			planId: "plan-taint-inject",
			ticketId: "A1",
			claimerId: "lit",
			attemptId: "r1",
		});
		await exec("p2-c2", {
			action: "claim",
			planId: "plan-taint-inject",
			ticketId: "A2",
			claimerId: "lit",
			attemptId: "r1",
		});
		await exec(
			"p2-s1",
			{
				action: "submit_artifact",
				planId: "plan-taint-inject",
				ticketId: "A1",
				artifacts: [{ path: "out.json", sha256: sha256Hex("out") }],
				autoCreateBlindReview: true,
			},
			makeMainCtx("child-tainted"),
		);
		expect(db.getTicket("plan-taint-inject", "A1")?.tainted).toBe(true);
		expect(db.getTicket("plan-taint-inject", "A1")?.taintSources).toContain("pdf:evil");
		expect(db.getTicket("plan-taint-inject", "A1:blind_review")?.tainted).toBe(true);
		expect(db.getTicket("plan-taint-inject", "A1:blind_review")?.taintSources).toContain("pdf:evil");

		await exec(
			"p2-s2",
			{ action: "submit_param_card", planId: "plan-taint-inject", ticketId: "A2", card: VALID_CARD },
			makeMainCtx("child-tainted"),
		);
		expect(db.getTicket("plan-taint-inject", "A2")?.tainted).toBe(true);
		expect(db.getTicket("plan-taint-inject", "A2")?.taintSources).toContain("pdf:evil");

		const qRes = await exec(
			"p2-q1",
			{ action: "ask_question", planId: "plan-taint-inject", ticketId: "A1", summary: "Need check" },
			makeMainCtx("child-tainted"),
		);
		const qTicket = (
			qRes.details as { createdTicket: { tainted: boolean; taintSources: string[]; title: string } }
		).createdTicket;
		expect(qTicket.tainted).toBe(true);
		expect(qTicket.taintSources).toContain("pdf:evil");
		expect(qTicket.title).toContain("(by lit)");
	} finally {
		db.close();
	}
});

it("binds child runtime attemptId/botId on claim and prevents tainted child from approving untainted blind_review", async () => {
	const db = openPlanDb({ dataDir: mkTempDir("pi-bots-review-taint-") });
	try {
		const { exec } = await setupParkedAuthPlan(db);
		await exec("p3", {
			action: "create",
			planId: "plan-rev-guard",
			title: "Review guard",
			tickets: [
				{ ticketId: "C1", kind: "task", title: "Open task" },
				{ ticketId: "R1", kind: "blind_review", title: "Untainted review", deps: ["C1"] },
			],
		});
		const claimed = await exec(
			"p3-c1",
			{ action: "claim", planId: "plan-rev-guard", ticketId: "C1" },
			makeMainCtx("child-clean"),
		);
		expect((claimed.details as { ticket: { claimedBy: string; attemptId: string } }).ticket).toMatchObject({
			claimedBy: "peer-child",
			attemptId: "r1",
		});
		await exec(
			"p3-s1",
			{
				action: "submit_artifact",
				planId: "plan-rev-guard",
				ticketId: "C1",
				artifacts: [{ path: "c1.json", sha256: sha256Hex("c1") }],
			},
			makeMainCtx("child-clean"),
		);
		await exec("p3-cr1", {
			action: "claim",
			planId: "plan-rev-guard",
			ticketId: "R1",
			claimerId: "lit",
			attemptId: "r1",
		});
		await expect(
			exec(
				"p3-sr-bad",
				{
					action: "submit_review",
					planId: "plan-rev-guard",
					ticketId: "R1",
					verdict: "approve",
					summary: "Silent tainted approve",
				},
				makeMainCtx("child-tainted"),
			),
		).rejects.toThrow(/tainted session.*cannot approve untainted blind_review/i);
		const reqChanges = await exec(
			"p3-sr-rc",
			{
				action: "submit_review",
				planId: "plan-rev-guard",
				ticketId: "R1",
				verdict: "request_changes",
				summary: "Needs revision",
			},
			makeMainCtx("child-tainted"),
		);
		const rcDetails = reqChanges.details as {
			reviewTicket: { tainted: boolean; taintSources: string[] };
			rework: { createdTicket: { tainted: boolean; taintSources: string[] } };
		};
		expect(rcDetails.reviewTicket.tainted).toBe(true);
		expect(rcDetails.reviewTicket.taintSources).toContain("pdf:evil");
		expect(rcDetails.rework.createdTicket.tainted).toBe(true);
		expect(rcDetails.rework.createdTicket.taintSources).toContain("pdf:evil");
	} finally {
		db.close();
	}
});
