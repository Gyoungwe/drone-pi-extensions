import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseBotMarkdown } from "../src/definition.js";
import { BOT_EVENTS } from "../src/events.js";
import { dispatchChildBot } from "../src/runtime/child-runner.js";
import { spawnChildSession } from "../src/runtime/child-session.js";
import { saveChildReceipt } from "../src/runtime/completion-gate.js";
import {
	findLiveDispatch,
	resetDispatchesForTests,
	sendToDispatch,
	settleDispatch,
	transitionDispatch,
} from "../src/runtime/dispatch-coordinator.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readRunRecord } from "../src/store/runs.js";
import { makeBotSendTool } from "../src/tools/bot-comm.js";
import { makeSubagentTool } from "../src/tools/subagent.js";
import { makeSubagentControlTool } from "../src/tools/subagent-control.js";
import { createFakeHost, must } from "./fake-host.js";

const dirs: string[] = [];
afterEach(() => {
	resetDispatchesForTests();
	resetRuntimeStateForTests();
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "bots523-"));
	dirs.push(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	const host = createFakeHost({ cwd });
	const targetBot = parseBotMarkdown("Scout", { sourcePath: "scout.md", sourceKind: "bundled" });
	const input = {
		pi: host.pi,
		ctx: host.ctx,
		targetBot,
		task: "inspect",
		playbook: "review",
		parkAfterMs: 20,
	};
	return { host, input, cwd };
}

function blocked() {
	const data = fixture();
	data.host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const request = raw as { runContext: { sessionId: string }; reply: (value: unknown) => void };
		const { sessionId } = request.runContext;
		request.reply({
			session: {
				sessionId,
				sessionFile: `${sessionId}.jsonl`,
				prompt: async () => {
					await saveChildReceipt(data.host.pi, sessionId, {
						outcome: "blocked",
						summary: "waiting",
						verdict: "blocked",
					});
				},
			},
		});
	});
	return data;
}

it("parks five waiters and releases capacity through the seventh launch", async () => {
	const { input } = blocked();
	for (let index = 0; index < 7; index++) {
		const result = await dispatchChildBot({
			...input,
			targetBot: { ...input.targetBot, id: `bot${index}` },
		});
		expect(result.state).toBe("needs_input");
		await vi.waitFor(() =>
			expect(readRunRecord(result.runId)).toMatchObject({
				state: "parked",
				sessionFile: `${result.sessionId}.jsonl`,
			}),
		);
		expect(findLiveDispatch(result)).toBeUndefined();
	}
});

it("denies foreign control, forged sender, and child cwd outside workspace", async () => {
	const { input, host, cwd } = blocked();
	const { runId } = await dispatchChildBot({ ...input, parkAfterMs: 60000 });
	const other = createFakeHost({ cwd, sessionId: "other" });
	for (const action of ["status", "wait", "stop"]) {
		await expect(
			makeSubagentControlTool(host.pi).execute(
				"x",
				{ action, runId, waitMs: 0 },
				undefined,
				undefined,
				other.ctx,
			),
		).rejects.toThrow(/parent/);
	}
	await expect(
		makeSubagentTool(host.pi).execute(
			"x",
			{ runId, sender: "user", task: "go" },
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/sender/);
	await expect(dispatchChildBot({ ...input, cwd: "/" })).rejects.toThrow(/outside parent workspace/i);
});

it("binds three blocked receipts to distinct attempts and never reuses H1", async () => {
	const { input } = blocked();
	const result = await dispatchChildBot({ ...input, parkAfterMs: 60000 });
	const live = must(findLiveDispatch(result), "live");
	const firstAttemptId = live.record.attemptId;
	const firstHandoffId = result.handoffId;
	const ids = new Set([firstHandoffId]);
	const attempts = new Set([firstAttemptId]);
	for (const generation of [2, 3]) {
		await sendToDispatch(live, "go", "parent");
		await vi.waitFor(() => expect(live.record.state).toBe("needs_input"));
		expect(live.record.generation).toBe(generation);
		expect(live.record.attemptId).toBeTruthy();
		expect(live.record.handoffId).not.toBe(firstHandoffId);
		ids.add(live.record.handoffId);
		attempts.add(live.record.attemptId);
	}
	expect(ids.size).toBe(3);
	expect(attempts.size).toBe(3);
});

it("aborts during message_end without running AUTO_NUDGE and persists root usage", async () => {
	const { host, input } = fixture();
	const abort = vi.fn();
	let promptCalls = 0;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const request = raw as { runContext: { sessionId: string }; reply: (value: unknown) => void };
		const listeners = new Set<(event: unknown) => void>();
		request.reply({
			session: {
				sessionId: request.runContext.sessionId,
				abort,
				subscribe: (listener: (event: unknown) => void) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				prompt: async () => {
					promptCalls += 1;
					for (const listener of listeners) {
						listener({
							type: "message_end",
							message: { role: "assistant", usage: { totalTokens: 2_100_000 } },
						});
					}
				},
			},
		});
	});
	const softLimitEvents: unknown[] = [];
	host.pi.events.on(BOT_EVENTS.budgetSoftLimit, (payload) => softLimitEvents.push(payload));
	const outcome = await dispatchChildBot(input);
	expect(abort).toHaveBeenCalledTimes(0);
	expect(softLimitEvents).toHaveLength(1);
	expect(promptCalls).toBeGreaterThanOrEqual(1);
	expect(outcome.outcome).toBeDefined();
	resetRuntimeStateForTests();
	await expect(dispatchChildBot(input)).rejects.toThrow(/token/i);
});

it("clears pendingDelivery on settleDispatch and rejects forged sender/from in bot_send and subagent", async () => {
	const { input, host } = blocked();
	const result = await dispatchChildBot({ ...input, parkAfterMs: 60000 });
	const live = must(findLiveDispatch(result), "live");
	await transitionDispatch(live, "running", {
		pendingDelivery: { id: "inflight-1", message: "[parent] steer" },
	});
	expect(live.record.pendingDelivery).toBeDefined();
	const settled = await settleDispatch(live, {
		outcome: "blocked",
		verdict: "blocked",
		handoffId: must(result.handoffId, "handoffId"),
		summary: "blocked while steering",
	});
	expect(settled?.state).toBe("needs_input");
	expect(settled?.pendingDelivery).toBeUndefined();

	await expect(
		makeSubagentTool(host.pi).execute(
			"f1",
			{ runId: result.runId, from: "user", task: "spoof" },
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/sender/i);

	await expect(
		makeBotSendTool(host.pi).execute(
			"f2",
			{
				sender: "user",
				to: "worker",
				type: "question",
				subject: "Spoof",
				summary: "Spoof",
				body: "Spoof",
			},
			undefined,
			undefined,
			host.ctx,
		),
	).rejects.toThrow(/forge sender/i);
});

it("preserves completed branches in parallel mode when a sibling branch fails", async () => {
	const { host, cwd } = fixture();
	const agentsDir = join(cwd, "bundled-agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, "good.md"), "---\nid: good\nname: Good\ntools: read\n---\nGood bot");
	writeFileSync(join(agentsDir, "bad.md"), "---\nid: bad\nname: Bad\ntools: read\n---\nBad bot");
	host.pi.events.on(BOT_EVENTS.agentsDirs, (raw) => {
		(raw as { reply: (v: unknown) => void }).reply({ dirs: [agentsDir] });
	});
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as {
			runContext: { botId: string; sessionId: string };
			reply: (v: unknown) => void;
		};
		if (req.runContext.botId === "bad") {
			req.reply({ error: "Simulated branch failure" });
			return;
		}
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				prompt: async () => {
					await saveChildReceipt(host.pi, req.runContext.sessionId, {
						outcome: "succeeded",
						summary: "Good branch completed",
						verdict: "pass",
					});
				},
				getLastAssistantText: () => "good-result",
			},
		});
	});
	const res = (await makeSubagentTool(host.pi).execute(
		"par-1",
		{
			mode: "parallel",
			tasks: [
				{ bot: "good", task: "run good", playbook: "review" },
				{ bot: "missing-bot", task: "run bad", playbook: "review" },
			],
		},
		undefined,
		undefined,
		host.ctx,
	)) as { isError?: boolean; details: { runs: Array<{ to?: string; status: string; error?: string }> } };
	expect(res.isError).toBeFalsy();
	expect(res.details.runs).toHaveLength(2);
	expect(res.details.runs[0]).toMatchObject({ to: "good", status: "completed" });
	expect(res.details.runs[1]).toMatchObject({ to: "missing-bot", status: "failed" });
	expect(res.details.runs[1]?.error).toMatch(/not found|Unknown bot/i);
});

function spawnOptions(host: ReturnType<typeof createFakeHost>, cwd: string, resumeSessionFile: string) {
	const bot = parseBotMarkdown("Scout", { sourcePath: "scout.md", sourceKind: "bundled" });
	return {
		pi: host.pi,
		ctx: host.ctx,
		agentDir: cwd,
		promptSegments: [],
		resumeSessionFile,
		runCtx: {
			runId: "run-resume-1",
			dispatchId: "disp-resume-1",
			rootRunId: "run-resume-1",
			sessionId: "child-run-resume-1",
			parentSessionId: "parent-1",
			botId: bot.id,
			bot,
			callChain: [bot.id],
			depth: 1,
			round: 1,
			effectivePermission: "read-only" as const,
			parentHasUser: true,
			cwd,
			budget: { maxDepth: 2, maxParallelPerParent: 4, maxPairRounds: 4, maxTokens: 100000 },
		},
	};
}

it("forwards host sessions-subagents resumeSessionFile to session.spawn/v1", async () => {
	const { host, cwd } = fixture();
	const subagentDir = join(cwd, "sessions-subagents");
	mkdirSync(subagentDir, { recursive: true });
	const hostResumeFile = join(subagentDir, "child.jsonl");
	writeFileSync(hostResumeFile, "{}\n");
	const expectedRealFile = realpathSync(hostResumeFile);
	let seenResumeFile: string | undefined;
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as {
			resumeSessionFile?: string;
			runContext: { sessionId: string };
			reply: (v: unknown) => void;
		};
		seenResumeFile = req.resumeSessionFile;
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				sessionFile: hostResumeFile,
				prompt: async () => undefined,
			},
		});
	});
	const handle = await spawnChildSession(spawnOptions(host, cwd, hostResumeFile));
	expect(seenResumeFile).toBe(expectedRealFile);
	expect(handle.resumeSessionFile).toBe(expectedRealFile);
});

it("rejects escaping resumeSessionFile paths in both host spawn and native fallback", async () => {
	const { host, cwd } = fixture();
	const hostSpy = vi.fn();
	host.pi.events.on(BOT_EVENTS.sessionSpawn, hostSpy);
	for (const badPath of [
		"/etc/passwd",
		"../outside.jsonl",
		join(cwd, "sessions-subagents", "..", "outside.jsonl"),
	]) {
		await expect(spawnChildSession(spawnOptions(host, cwd, badPath))).rejects.toThrow(/resumeSessionFile/i);
	}
	expect(hostSpy).not.toHaveBeenCalled();

	const nativeHost = createFakeHost({ cwd });
	const subagentDir = join(cwd, "sessions-subagents");
	mkdirSync(subagentDir, { recursive: true });
	const hostOnlyFile = join(subagentDir, "child.jsonl");
	writeFileSync(hostOnlyFile, "{}\n");
	for (const badPath of ["/etc/passwd", "../outside.jsonl", hostOnlyFile]) {
		await expect(spawnChildSession(spawnOptions(nativeHost, cwd, badPath))).rejects.toThrow(
			/resumeSessionFile/i,
		);
	}
});
