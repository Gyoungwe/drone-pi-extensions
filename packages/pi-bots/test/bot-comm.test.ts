import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { buildOutcome } from "../src/runtime/dispatch-attempt.js";
import {
	type LiveDispatch,
	registerLiveDispatch,
	resetDispatchesForTests,
} from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readHandoff } from "../src/store/handoffs.js";
import { listBotMessages, readBotMessage } from "../src/store/messages.js";
import { readRunRecord, upsertRunRecord } from "../src/store/runs.js";
import { makeBotAskParentTool, makeBotReportDoneTool } from "../src/tools/bot-receipt-tools.js";
import { makeContactSupervisorTool, makeHandoffReportTool } from "../src/tools/child-tools.js";
import type { BotMessageEnvelope, RunRecord } from "../src/types.js";
import { MAX_BOT_SUMMARY_LENGTH, normalizeSingleLineSummary } from "../src/types-envelope.js";
import { createFakeHost } from "./fake-host.js";

const envState: { tempDir: string; prevAgentDir: string | undefined } = {
	tempDir: "",
	prevAgentDir: undefined,
};

beforeEach(() => {
	envState.tempDir = mkdtempSync(join(tmpdir(), "pi-bots-comm-"));
	envState.prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = envState.tempDir;
	resetRuntimeStateForTests();
	resetDispatchesForTests();
});

afterEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	if (envState.prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prevAgentDir;
	rmSync(envState.tempDir, { recursive: true, force: true });
});

function makeChildDispatch(
	pi: ReturnType<typeof createFakeHost>["pi"],
	options: {
		runId: string;
		dispatchId: string;
		sessionId: string;
		parentSessionId: string;
		to?: string;
	},
) {
	const steered: string[] = [];
	const record: RunRecord = {
		v: 1,
		runId: options.runId,
		rootRunId: options.runId,
		dispatchId: options.dispatchId,
		attemptId: `att-${options.runId}`,
		sessionId: options.sessionId,
		parentSessionId: options.parentSessionId,
		from: "main",
		to: options.to ?? "analysis",
		depth: 1,
		round: 1,
		status: "running",
		state: "running",
		revision: 1,
		cwd: envState.tempDir,
		task: "run analysis",
		tokenUsage: 0,
		startedAt: new Date().toISOString(),
	};
	upsertRunRecord(record, envState.tempDir);
	const live: LiveDispatch = {
		pi,
		record,
		handle: {
			sessionId: options.sessionId,
			prompt: async () => undefined,
			abort: async () => undefined,
			dispose: async () => undefined,
			steer: async (text: string) => {
				steered.push(text);
			},
		},
		agentDir: envState.tempDir,
		resume: async () => undefined,
		stop: async () => undefined,
		stallAfterMs: 60_000,
	};
	registerLiveDispatch(live);
	return { live, steered };
}

it("normalizes summaries to single-line <=140 chars and redacts credentials and sensitive paths", () => {
	const raw =
		"Line one\nLine two with token=ghp_1234567890abcdef and ~/.ssh/id_ed25519 plus " +
		"extra details ".repeat(20);
	const normalized = normalizeSingleLineSummary(raw);
	expect(normalized.includes("\n")).toBe(false);
	expect(normalized.includes("\r")).toBe(false);
	expect(normalized.length).toBeLessThanOrEqual(MAX_BOT_SUMMARY_LENGTH);
	expect(normalized).not.toContain("ghp_1234567890abcdef");
	expect(normalized).not.toContain("id_ed25519");
	expect(normalized).toContain("[redacted");
});

it("supports peer question send and multiple replies binding inReplyTo", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "sess-scout" });
	piBots(host.pi);
	const events: unknown[] = [];
	host.pi.events.on(BOT_EVENTS.botMessage, (payload) => events.push(payload));
	getRuntimeState().sessionIdentities.set("sess-scout", { botId: "scout", isChild: false });
	getRuntimeState().sessionIdentities.set("sess-review", { botId: "review", isChild: false });

	const sendTool = host.tools.get("bot_send");
	const replyTool = host.tools.get("bot_reply");
	const sent = (await sendTool?.execute(
		"call-1",
		{
			to: "review",
			type: "question",
			subject: "Schema alignment\ncheck",
			summary: "Need review on\nBotMessageEnvelope v2 fields",
			body: "Please verify ~/.aws/credentials redaction with sk-testsecret123456789.",
			requestId: "req-align-1",
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { envelope: BotMessageEnvelope } };

	const questionEnv = sent.details.envelope;
	expect(questionEnv.version).toBe(2);
	expect(questionEnv.summary).not.toContain("\n");
	expect(questionEnv.body).not.toContain("sk-testsecret123456789");
	expect(questionEnv.body).not.toContain(".aws/credentials");
	expect(readBotMessage(questionEnv.id)?.id).toBe(questionEnv.id);

	const reviewCtx = {
		...host.ctx,
		sessionManager: { ...host.ctx.sessionManager, getSessionId: () => "sess-review" },
	};
	const r1 = (await replyTool?.execute(
		"call-2",
		{ messageId: questionEnv.id, summary: "Initial approval", body: "Looks good." },
		undefined,
		undefined,
		reviewCtx,
	)) as { details: { envelope: BotMessageEnvelope } };
	const r2 = (await replyTool?.execute(
		"call-3",
		{ requestId: "req-align-1", summary: "Follow-up check", body: "Artifacts verified." },
		undefined,
		undefined,
		reviewCtx,
	)) as { details: { envelope: BotMessageEnvelope } };
	expect(r1.details.envelope.inReplyTo).toBe(questionEnv.id);
	expect(r2.details.envelope.inReplyTo).toBe(questionEnv.id);
	expect(listBotMessages({ inReplyTo: questionEnv.id })).toHaveLength(2);
	expect(events).toHaveLength(3);
});

it("rejects forged sender and missing target in bot_reply", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "sess-scout" });
	piBots(host.pi);
	getRuntimeState().sessionIdentities.set("sess-scout", { botId: "scout", isChild: false });
	const sent = (await host.tools
		.get("bot_send")
		?.execute(
			"c1",
			{ to: "review", type: "question", subject: "Q", summary: "Summary", body: "Body" },
			undefined,
			undefined,
			host.ctx,
		)) as { details: { envelope: BotMessageEnvelope } };
	const replyTool = host.tools.get("bot_reply");
	await expect(
		replyTool?.execute(
			"c2",
			{ messageId: sent.details.envelope.id, from: "admin", summary: "Forged", body: "Spoof" },
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/forge sender/i);
	await expect(
		replyTool?.execute(
			"c3",
			{ messageId: "msg-missing", summary: "hi", body: "body" },
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/not found/i);
});

it("delivers mid-flight instructions to an owned live child bot and blocks cross-parent and read-only senders", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "parent-1" });
	piBots(host.pi);
	const sendTool = host.tools.get("bot_send");
	const { steered } = makeChildDispatch(host.pi, {
		runId: "run-child-1",
		dispatchId: "disp-child-1",
		sessionId: "child-sess-1",
		parentSessionId: "parent-1",
	});

	const res = (await sendTool?.execute(
		"call-steer",
		{
			to: "disp-child-1",
			type: "handoff",
			subject: "Refine parameters",
			summary: "Switch to strand-specific quantification",
			body: "Use --strandedness reverse for this run.",
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { targetKind: string; delivered: boolean } };
	expect(res.details).toMatchObject({ targetKind: "child", delivered: true });
	expect(steered[0]).toContain("Refine parameters");

	const otherParentCtx = {
		...host.ctx,
		sessionManager: { ...host.ctx.sessionManager, getSessionId: () => "parent-other" },
	};
	await expect(
		sendTool?.execute(
			"call-cross",
			{ to: "disp-child-1", type: "status", subject: "Hijack", summary: "Blocked", body: "No" },
			undefined,
			undefined,
			otherParentCtx,
		),
	).rejects.toThrow(/another parent session/i);

	getRuntimeState().sessionIdentities.set("parent-1", { botId: "review", isChild: false });
	await expect(
		sendTool?.execute(
			"call-ro",
			{ to: "disp-child-1", type: "handoff", subject: "Ro", summary: "Blocked", body: "No" },
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/read-only review bot/i);
});

it("validates bot_report outcome and keeps legacy aliases compatible", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "worker-1" });
	piBots(host.pi);
	const receipts: unknown[] = [];
	host.pi.events.on(BOT_EVENTS.botReceipt, (payload) => receipts.push(payload));
	const reportTool = host.tools.get("bot_report");

	await expect(
		reportTool?.execute("c0", { summary: "Missing outcome" }, undefined, undefined, host.ctx),
	).rejects.toThrow(/outcome/i);

	const reported = (await reportTool?.execute(
		"c1",
		{
			outcome: "succeeded",
			summary: "Completed QC\nwith zero errors",
			verdict: "pass",
			artifacts: [{ path: "results/qc.tsv", kind: "table", summary: "QC summary" }],
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { outcome: string; summary: string; envelope: BotMessageEnvelope } };
	expect(reported.details.outcome).toBe("succeeded");
	expect(reported.details.summary).not.toContain("\n");
	expect(reported.details.envelope.kind).toBe("done");
	expect(receipts).toHaveLength(1);

	const doneRes = (await makeBotReportDoneTool(host.pi).execute(
		"c2",
		{ outcome: "succeeded", summary: "Legacy done" },
		undefined,
		undefined,
		host.ctx,
	)) as { details: { v: number; outcome: string } };
	expect(doneRes.details).toMatchObject({ v: 2, outcome: "succeeded" });

	const askRes = (await makeBotAskParentTool(host.pi).execute(
		"c3",
		{ blockingReason: "Need genome", openQuestions: ["GRCh38?"], summary: "Blocked" },
		undefined,
		undefined,
		host.ctx,
	)) as { details: { outcome: string } };
	expect(askRes.details.outcome).toBe("blocked");

	const hoRes = (await makeHandoffReportTool(host.pi).execute(
		"c4",
		{ verdict: "pass", summary: "Legacy handoff", evidence: [{ path: "README.md", lineStart: 1 }] },
		undefined,
		undefined,
		host.ctx,
	)) as { details: { v: number; verdict: string } };
	expect(hoRes.details).toMatchObject({ v: 1, verdict: "pass" });

	const steerSpy = vi.fn();
	getRuntimeState().parentBridges.set("worker-1", {
		parentSessionId: "main-1",
		hasUI: false,
		sendSteer: steerSpy,
	});
	const supRes = (await makeContactSupervisorTool(host.pi).execute(
		"c5",
		{ kind: "progress_update", message: "Halfway done" },
		undefined,
		undefined,
		host.ctx,
	)) as { details: { kind: string; delivered: boolean } };
	expect(supRes.details).toMatchObject({ kind: "progress_update", delivered: true });
	expect(steerSpy).toHaveBeenCalledWith("Halfway done");
});

it("preserves full 300+ char multi-field bot_report receipt in handoff and parent outcome text while keeping envelope compact", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "child-review-sess" });
	piBots(host.pi);
	const { live } = makeChildDispatch(host.pi, {
		runId: "run-review-full",
		dispatchId: "disp-review-full",
		sessionId: "child-review-sess",
		parentSessionId: "main-sess",
		to: "review",
	});
	const longSummary = [
		"Completed full audit of all 7 analysis tables and verified numerical consistency across cohorts.",
		"Section 1-4: sample counts (n=1,248), p-values, and FDR adjustments match raw TSV outputs.",
		"Section 5-7: differential expression fold-changes (log2FC=2.34, padj=1.2e-6) and pathway enrichment scores confirmed.",
		"Final conclusion: all 7 sections verified with zero discrepancies — ready for manuscript export.",
	].join("\n");
	expect(longSummary.length).toBeGreaterThan(300);

	const reported = (await host.tools.get("bot_report")?.execute(
		"c-full-report",
		{
			outcome: "succeeded",
			verdict: "pass",
			summary: longSummary,
			findings: [
				{
					message: "Cohort B batch effect properly normalized",
					evidence: [{ path: "results/cohort_b_qc.tsv", lineStart: 12, lineEnd: 18, note: "PCA variance" }],
				},
			],
			evidence: [{ path: "results/summary_metrics.json", lineStart: 1, quote: "fdr_pass=true" }],
			artifacts: [{ path: "results/audit_report.md", kind: "report", summary: "Full 7-section audit" }],
			checksRun: [{ name: "stats-cross-check", status: "passed", summary: "7/7 tables matched" }],
			openQuestions: ["Should supplementary Table S4 also be exported to XLSX?"],
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { handoffId: string; summary: string; envelope: BotMessageEnvelope } };

	expect(reported.details.envelope.summary.length).toBeLessThanOrEqual(MAX_BOT_SUMMARY_LENGTH);
	expect(reported.details.envelope.summary).not.toContain("\n");

	const savedHandoff = readHandoff(reported.details.handoffId, envState.tempDir);
	expect(savedHandoff?.summary).toBe(longSummary);

	const settledRun = readRunRecord("run-review-full", envState.tempDir);
	expect(settledRun?.summary).toBe(longSummary);
	expect(settledRun?.handoffId).toBe(reported.details.handoffId);

	const outcome = buildOutcome(
		settledRun ?? live.record,
		{
			v: 1,
			runId: "run-review-full",
			rootRunId: "run-review-full",
			from: "main",
			to: "review",
			depth: 1,
			round: 1,
			status: "completed",
		},
		live.handle,
		envState.tempDir,
	);
	expect(outcome.text).toContain(longSummary);
	expect(outcome.text).toContain("ready for manuscript export.");
	expect(outcome.text).toContain("Verdict: pass");
	expect(outcome.text).toContain("Cohort B batch effect properly normalized");
	expect(outcome.text).toContain("results/summary_metrics.json:1");
	expect(outcome.text).toContain("results/audit_report.md (report): Full 7-section audit");
	expect(outcome.text).toContain("stats-cross-check: passed (7/7 tables matched)");
	expect(outcome.text).toContain("Should supplementary Table S4 also be exported to XLSX?");
});
