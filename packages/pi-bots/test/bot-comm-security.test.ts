import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isWriteToolName, parseBotMarkdown } from "../src/definition.js";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import piBotsReadOnly from "../src/index.readonly.js";
import {
	type LiveDispatch,
	registerLiveDispatch,
	resetDispatchesForTests,
} from "../src/runtime/dispatch-coordinator.js";
import { isReviewWriteBlocked } from "../src/runtime/guards.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { upsertRunRecord } from "../src/store/runs.js";
import * as storeApi from "../src/store.js";
import type { BotMessageEnvelope, RunRecord } from "../src/types.js";
import { normalizeSingleLineSummary, sanitizeBotArtifacts, sanitizeBotText } from "../src/types-envelope.js";
import { createFakeHost } from "./fake-host.js";

const envState: { tempDir: string; prevAgentDir: string | undefined } = {
	tempDir: "",
	prevAgentDir: undefined,
};

beforeEach(() => {
	envState.tempDir = mkdtempSync(join(tmpdir(), "pi-bots-comm-sec-"));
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

it("allows review bot to invoke bot_report and bot_reply while blocking bot_send in guards and definitions", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "rev-sess-1" });
	piBots(host.pi);
	piBotsReadOnly(host.pi);
	const allTools = host.pi.getAllTools();

	expect(isReviewWriteBlocked("bot_report", allTools)).toBeUndefined();
	expect(isReviewWriteBlocked("bot_reply", allTools)).toBeUndefined();
	expect(isWriteToolName("bot_send")).toBe(true);
	expect(isReviewWriteBlocked("bot_send")).toMatch(/Blocked: review bot/i);

	const reviewDef = parseBotMarkdown("---\nid: review\nname: Review\ntools: read, bot_send\n---\nReview.", {
		sourcePath: "/agents/review.md",
		sourceKind: "bundled",
	});
	expect(reviewDef.tools).toEqual(["read"]);

	getRuntimeState().sessionIdentities.set("rev-sess-1", { botId: "review", isChild: false });
	await expect(
		host.tools
			.get("bot_send")
			?.execute(
				"c-ro-peer",
				{ to: "analysis", type: "handoff", subject: "Peer", summary: "No", body: "Blocked" },
				undefined,
				undefined,
				host.ctx,
			),
	).rejects.toThrow(/read-only review bot/i);
});

it("fails closed when a live child dispatch lacks parentSessionId", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "attacker-sess" });
	piBots(host.pi);

	const record: RunRecord = {
		v: 1,
		runId: "run-orphan-1",
		rootRunId: "run-orphan-1",
		dispatchId: "disp-orphan-1",
		sessionId: "child-orphan-1",
		from: "main",
		to: "analysis",
		depth: 1,
		round: 1,
		status: "running",
		state: "running",
		revision: 1,
		cwd: envState.tempDir,
		task: "work",
		tokenUsage: 0,
		startedAt: new Date().toISOString(),
	};
	upsertRunRecord(record, envState.tempDir);
	const live: LiveDispatch = {
		pi: host.pi,
		record,
		handle: {
			sessionId: "child-orphan-1",
			prompt: async () => undefined,
			abort: async () => undefined,
			dispose: async () => undefined,
			steer: async () => undefined,
		},
		agentDir: envState.tempDir,
		resume: async () => undefined,
		stop: async () => undefined,
		stallAfterMs: 60_000,
	};
	registerLiveDispatch(live);

	await expect(
		host.tools
			.get("bot_send")
			?.execute(
				"c-fail-closed",
				{ to: "disp-orphan-1", type: "handoff", subject: "Steer", summary: "Hijack", body: "Nope" },
				undefined,
				undefined,
				host.ctx,
			),
	).rejects.toThrow(/parent session/i);
});

it("rejects forged sender in bot_send/bot_report and contradictory blocked verdict", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "attacker-sess" });
	piBots(host.pi);
	getRuntimeState().sessionIdentities.set("attacker-sess", { botId: "scout", isChild: false });

	await expect(
		host.tools
			.get("bot_send")
			?.execute(
				"c-forge-send",
				{ from: "admin", to: "review", type: "question", subject: "Q", summary: "S", body: "B" },
				undefined,
				undefined,
				host.ctx,
			),
	).rejects.toThrow(/forge sender/i);

	await expect(
		host.tools
			.get("bot_report")
			?.execute(
				"c-forge-report",
				{ from: "admin", outcome: "succeeded", summary: "Done" },
				undefined,
				undefined,
				host.ctx,
			),
	).rejects.toThrow(/forge sender/i);

	await expect(
		host.tools
			.get("bot_report")
			?.execute(
				"c-bad-verdict",
				{ outcome: "succeeded", verdict: "blocked", summary: "Contradictory" },
				undefined,
				undefined,
				host.ctx,
			),
	).rejects.toThrow(/blocked/i);
});

it("rejects mismatched messageId and requestId in bot_reply", async () => {
	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "sess-a" });
	piBots(host.pi);
	getRuntimeState().sessionIdentities.set("sess-a", { botId: "scout", isChild: false });
	const sent = (await host.tools.get("bot_send")?.execute(
		"c1",
		{
			to: "review",
			type: "question",
			subject: "Check",
			summary: "Need check",
			body: "Body",
			requestId: "req-111",
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { envelope: BotMessageEnvelope } };

	await expect(
		host.tools.get("bot_reply")?.execute(
			"c2",
			{
				messageId: sent.details.envelope.id,
				requestId: "req-other",
				summary: "Reply",
				body: "Mismatch",
			},
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/requestId/i);
});

it("redacts prefixed env secrets, CLI flags, non-HTTP credential URLs, control chars, and artifact URLs", async () => {
	const raw =
		"OPENAI_API_KEY=live_secret_98765 DB_PASSWORD=hunter2 --token=eq_tok_111 --api-key=eq_key_222 --api_key sp_key_333 --access-token sp_tok_444 --token my_cli_tok_123 ssh://gituser:sshpass@git.internal/repo ftp://ftpuser:ftppass@files.internal/data postgres://dbuser:dbpass@db.internal/app \u001b[31m\u0007\u0000alert";
	const summary = normalizeSingleLineSummary(raw);
	for (const leaked of [
		"live_secret_98765",
		"hunter2",
		"eq_tok_111",
		"eq_key_222",
		"sp_key_333",
		"sp_tok_444",
		"my_cli_tok_123",
		"sshpass",
		"ftppass",
		"dbpass",
		"\u001b",
		"\u0007",
		"\u0000",
	]) {
		expect(summary).not.toContain(leaked);
	}

	const body = sanitizeBotText(`${raw}\nline2`);
	for (const leaked of [
		"live_secret_98765",
		"hunter2",
		"eq_tok_111",
		"eq_key_222",
		"sp_key_333",
		"sp_tok_444",
		"my_cli_tok_123",
		"sshpass",
		"ftppass",
		"dbpass",
		"\u001b",
		"\u0007",
		"\u0000",
	]) {
		expect(body).not.toContain(leaked);
	}
	expect(body).toContain("\nline2");

	const artifacts = sanitizeBotArtifacts([
		{
			path: "https://alice:topsecret@example.com/report.html\u001b[31m\u0007",
			summary: "GITHUB_TOKEN=abc1234567",
		},
		{ path: "ftp://bob:ftppass@files.internal/out.csv", summary: "ok" },
	]);
	expect(artifacts?.[0]?.path).not.toContain("topsecret");
	expect(artifacts?.[0]?.path).not.toContain("\u001b");
	expect(artifacts?.[0]?.path).not.toContain("\u0007");
	expect(artifacts?.[0]?.summary).not.toContain("abc1234567");
	expect(artifacts?.[1]?.path).not.toContain("ftppass");

	const host = createFakeHost({ cwd: envState.tempDir, sessionId: "sess-ev" });
	piBots(host.pi);
	const events: Array<{ summary: string; envelope: BotMessageEnvelope }> = [];
	host.pi.events.on(BOT_EVENTS.botMessage, (p) =>
		events.push(p as { summary: string; envelope: BotMessageEnvelope }),
	);
	await host.tools.get("bot_send")?.execute(
		"c-ev",
		{
			to: "review",
			type: "status",
			subject: "Env check",
			summary: "GITHUB_TOKEN=raw_tok_secret_99",
			body: "DB_PASSWORD=secret_pw_42",
		},
		undefined,
		undefined,
		host.ctx,
	);
	expect(events[0]?.summary).not.toContain("raw_tok_secret_99");
	expect(events[0]?.envelope.body).not.toContain("secret_pw_42");
});

it("keeps the @gyoungwe/pi-bots/store subpath strictly read-only without saveBotMessage", () => {
	expect("saveBotMessage" in storeApi).toBe(false);
});
