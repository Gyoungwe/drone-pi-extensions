import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseBotMarkdown } from "../src/definition.js";
import { type BatchSettledEventPayload, BOT_EVENTS } from "../src/events.js";
import { dispatchChildBot } from "../src/runtime/child-runner.js";
import { saveChildReceipt } from "../src/runtime/completion-gate.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { readRunRecord } from "../src/store/runs.js";
import { botReportParameters } from "../src/tools/bot-comm-schema.js";
import { makeSubagentTool } from "../src/tools/subagent.js";
import { makeSubagentControlTool } from "../src/tools/subagent-control.js";
import {
	classifyToolProvenance,
	formatChildOutputWithProvenance,
	mergeTaint,
	UNTRUSTED_CHILD_DATA_END,
	UNTRUSTED_CHILD_DATA_START,
} from "../src/types-envelope.js";
import { createFakeHost, must } from "./fake-host.js";

const dirs: string[] = [];

afterEach(() => {
	vi.useRealTimers();
	resetDispatchesForTests();
	resetRuntimeStateForTests();
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createWorkspace(botIds: string[]) {
	const cwd = mkdtempSync(join(tmpdir(), "bots580-w3w4-"));
	dirs.push(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	const agentsDir = join(cwd, "agents");
	mkdirSync(agentsDir, { recursive: true });
	for (const id of botIds) {
		writeFileSync(join(agentsDir, `${id}.md`), `---\nid: ${id}\nname: ${id}\ntools: read\n---\n${id}`);
	}
	const host = createFakeHost({ cwd });
	host.pi.events.on(BOT_EVENTS.agentsDirs, (raw) => {
		(raw as { reply: (v: unknown) => void }).reply({ dirs: [agentsDir] });
	});
	return { cwd, host };
}

function makeBot(id: string) {
	return parseBotMarkdown(`---\nid: ${id}\nname: ${id}\ntools: read\n---\nWork`, {
		sourcePath: `${id}.md`,
		sourceKind: "bundled",
	});
}

function attachControllableSpawns(host: ReturnType<typeof createFakeHost>) {
	const sessions = new Map<
		string,
		{
			sessionId: string;
			emit: (event: unknown) => void;
			finish: (outcome: "succeeded" | "blocked", summary?: string) => Promise<void>;
			abortSpy: ReturnType<typeof vi.fn>;
		}
	>();
	host.pi.events.on(BOT_EVENTS.sessionSpawn, (raw) => {
		const req = raw as { runContext: { botId: string; sessionId: string }; reply: (v: unknown) => void };
		const listeners = new Set<(event: unknown) => void>();
		const abortSpy = vi.fn(async () => undefined);
		let release: (() => void) | undefined;
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		sessions.set(req.runContext.botId, {
			sessionId: req.runContext.sessionId,
			abortSpy,
			emit: (event) => {
				for (const fn of listeners) fn(event);
			},
			finish: async (outcome, summary) => {
				await saveChildReceipt(host.pi, req.runContext.sessionId, {
					outcome,
					verdict: outcome === "blocked" ? "blocked" : "pass",
					summary: summary ?? `${req.runContext.botId} ${outcome}`,
					...(outcome === "blocked" ? { blockingReason: "need input", openQuestions: ["proceed?"] } : {}),
				});
				release?.();
			},
		});
		req.reply({
			session: {
				sessionId: req.runContext.sessionId,
				abort: abortSpy,
				subscribe: (fn: (event: unknown) => void) => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
				prompt: () => done,
			},
		});
	});
	return sessions;
}

it("renews waitMode=sync past 90s on active heartbeats up to 300s and returns settled outcome", async () => {
	vi.useFakeTimers();
	const { host } = createWorkspace(["worker"]);
	const sessions = attachControllableSpawns(host);
	const promise = dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: makeBot("worker"),
		task: "long bio job",
		playbook: "review",
		waitMode: "sync",
	});

	await vi.advanceTimersByTimeAsync(50_000);
	must(sessions.get("worker")).emit({ type: "message_update", delta: "step 1" });
	await vi.advanceTimersByTimeAsync(50_000);
	must(sessions.get("worker")).emit({ type: "message_update", delta: "step 2" });
	await vi.advanceTimersByTimeAsync(50_000);
	await must(sessions.get("worker")).finish("succeeded", "Finished at 150s");

	const outcome = await promise;
	expect(outcome.state).toBe("finished");
	expect(outcome.status).toBe("completed");
	expect(outcome.text).toContain("Finished at 150s");
});

it("detaches waitMode=sync on silent stall and respects explicit short waitMs", async () => {
	vi.useFakeTimers();
	const { host } = createWorkspace(["silent", "short-bot"]);
	attachControllableSpawns(host);

	const stallPromise = dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: makeBot("silent"),
		task: "silent stall",
		playbook: "review",
		waitMode: "sync",
	});
	await vi.advanceTimersByTimeAsync(90_500);
	expect((await stallPromise).state).toBe("running");

	const shortPromise = dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: makeBot("short-bot"),
		task: "explicit short timeout",
		playbook: "review",
		waitMode: "sync",
		waitMs: 5_000,
	});
	await vi.advanceTimersByTimeAsync(5_100);
	expect((await shortPromise).state).toBe("running");
});

it("aborts waitMode=sync immediately when AbortSignal fires", async () => {
	const { host } = createWorkspace(["abortable"]);
	const sessions = attachControllableSpawns(host);
	const ac = new AbortController();
	const promise = dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: makeBot("abortable"),
		task: "cancel me",
		playbook: "review",
		waitMode: "sync",
		signal: ac.signal,
	});
	await new Promise((r) => setTimeout(r, 20));
	ac.abort();
	const outcome = await promise;
	expect(must(sessions.get("abortable")).abortSpy).toHaveBeenCalledTimes(1);
	expect(outcome.state).toBe("cancelled");
	expect(outcome.status).toBe("aborted");
});

it("subagent_control(action=wait) renews past 90s on heartbeat up to 300s", async () => {
	vi.useFakeTimers();
	const { host } = createWorkspace(["ctrl"]);
	const sessions = attachControllableSpawns(host);
	const launched = await dispatchChildBot({
		pi: host.pi,
		ctx: host.ctx,
		targetBot: makeBot("ctrl"),
		task: "async then wait",
		playbook: "review",
		waitMode: "async",
	});
	const waitPromise = makeSubagentControlTool(host.pi).execute(
		"w1",
		{ action: "wait", runId: launched.runId },
		undefined,
		undefined,
		host.ctx,
	);
	await vi.advanceTimersByTimeAsync(60_000);
	must(sessions.get("ctrl")).emit({ type: "tool_execution_start", toolName: "read", toolCallId: "t1" });
	await vi.advanceTimersByTimeAsync(60_000);
	await must(sessions.get("ctrl")).finish("succeeded", "Control wait done at 120s");
	await vi.advanceTimersByTimeAsync(200);

	const res = (await waitPromise) as { details: Array<{ state: string; summary?: string }> };
	expect(res.details[0]?.state).toBe("finished");
	expect(res.details[0]?.summary).toContain("Control wait done at 120s");
});

it("coalesces 4 parallel background bots into 1 batch wake-up and keeps single task unchanged", async () => {
	const { host } = createWorkspace(["b1", "b2", "b3", "b4", "solo"]);
	const sessions = attachControllableSpawns(host);
	const runSettledEvents: unknown[] = [];
	const batchEvents: BatchSettledEventPayload[] = [];
	host.pi.events.on(BOT_EVENTS.runSettled, (ev) => runSettledEvents.push(ev));
	host.pi.events.on(BOT_EVENTS.batchSettled, (ev) => batchEvents.push(ev as BatchSettledEventPayload));

	const subagent = makeSubagentTool(host.pi);
	const parallelRes = (await subagent.execute(
		"par-4",
		{
			mode: "parallel",
			waitMode: "async",
			tasks: ["b1", "b2", "b3", "b4"].map((bot) => ({ bot, task: `run ${bot}`, playbook: "review" })),
		},
		undefined,
		undefined,
		host.ctx,
	)) as { details: { batchId?: string; runs: Array<{ runId: string; batchId?: string }> } };

	expect(parallelRes.details.batchId).toMatch(/^batch-/);
	for (const run of parallelRes.details.runs) {
		expect(readRunRecord(run.runId)?.batchId).toBe(parallelRes.details.batchId);
	}
	for (const id of ["b1", "b2", "b3"]) await must(sessions.get(id)).finish("succeeded");
	await new Promise((r) => setTimeout(r, 25));
	expect(batchEvents).toHaveLength(0);
	expect(host.userMessages).toHaveLength(0);

	await must(sessions.get("b4")).finish("succeeded");
	await vi.waitFor(() => expect(batchEvents).toHaveLength(1));
	expect(batchEvents[0]).toMatchObject({ reason: "all_settled", total: 4, settledCount: 4, runningCount: 0 });
	expect(host.userMessages).toHaveLength(0);
	expect(runSettledEvents).toHaveLength(4);
	for (const ev of runSettledEvents as Array<{ batchId?: string; batchSize?: number }>) {
		expect(ev.batchId).toBe(parallelRes.details.batchId);
		expect(ev.batchSize).toBe(4);
	}

	const singleRes = (await subagent.execute(
		"solo-1",
		{ mode: "parallel", waitMode: "async", tasks: [{ bot: "solo", task: "solo", playbook: "review" }] },
		undefined,
		undefined,
		host.ctx,
	)) as { details: { batchId?: string } };
	expect(singleRes.details.batchId).toBeUndefined();
	await must(sessions.get("solo")).finish("succeeded");
	await vi.waitFor(() => expect(runSettledEvents).toHaveLength(5));
});

it("wakes parent immediately when any member in a 4-bot batch hits needs_input", async () => {
	const { host } = createWorkspace(["m1", "m2", "m3", "m4"]);
	const sessions = attachControllableSpawns(host);
	const batchEvents: BatchSettledEventPayload[] = [];
	host.pi.events.on(BOT_EVENTS.batchSettled, (ev) => batchEvents.push(ev as BatchSettledEventPayload));

	await makeSubagentTool(host.pi).execute(
		"par-blocked",
		{
			mode: "parallel",
			waitMode: "async",
			tasks: ["m1", "m2", "m3", "m4"].map((bot) => ({ bot, task: `run ${bot}`, playbook: "review" })),
		},
		undefined,
		undefined,
		host.ctx,
	);
	await must(sessions.get("m1")).finish("succeeded");
	await new Promise((r) => setTimeout(r, 20));
	expect(batchEvents).toHaveLength(0);

	await must(sessions.get("m2")).finish("blocked");
	await vi.waitFor(() => expect(batchEvents).toHaveLength(1));
	expect(batchEvents[0]).toMatchObject({ reason: "needs_input", total: 4, settledCount: 2, runningCount: 2 });
	expect(host.userMessages).toHaveLength(0);
});

it("classifies curated bio APIs as curated_api and upgrades untrusted/mixed monotonically", () => {
	for (const tool of ["bio_db", "omics_fetch", "literature_search", "citation_verify"]) {
		expect(classifyToolProvenance({ toolName: tool, args: { id: "GSE123" }, openWorldHint: true })).toEqual({
			trustTier: "curated_api",
			taintSources: [tool],
		});
	}
	for (const bad of [
		{ toolName: "web_search", args: { q: "test" } },
		{ toolName: "fetch_content", args: { url: "https://example.com" } },
		{ toolName: "read", args: { path: "papers/study.pdf" } },
		{ toolName: "mcp_custom_server", args: {} },
		{ toolName: "unknown_remote", args: {}, openWorldHint: true },
	]) {
		expect(classifyToolProvenance(bad)).toMatchObject({ trustTier: "untrusted", tainted: true });
	}
	const upgraded = mergeTaint(
		{ trustTier: "curated_api", taintSources: ["bio_db"] },
		{ trustTier: "untrusted", tainted: true, taintSources: ["fetch_content"] },
		{ trustTier: "curated_api", taintSources: ["omics_fetch"] },
	);
	expect(upgraded).toEqual({
		trustTier: "untrusted",
		tainted: true,
		taintSources: ["bio_db", "fetch_content", "omics_fetch"],
	});
	const curatedOut = formatChildOutputWithProvenance("GSE123", {
		trustTier: "curated_api",
		taintSources: ["bio_db"],
	});
	expect(curatedOut).toContain("[provenance: curated_api; sources: bio_db]");
	expect(curatedOut).not.toContain(UNTRUSTED_CHILD_DATA_START);
	const untrustedOut = formatChildOutputWithProvenance("PDF excerpt", upgraded);
	expect(untrustedOut).toContain(UNTRUSTED_CHILD_DATA_START);
	expect(untrustedOut).toContain(UNTRUSTED_CHILD_DATA_END);
});

it("omits UNTRUSTED fence for pure curated_api child runs and enforces full fence on mixed PDF runs", async () => {
	const { host } = createWorkspace(["curated", "mixed"]);
	const sessions = attachControllableSpawns(host);
	const subagent = makeSubagentTool(host.pi);
	type Res = {
		content: Array<{ text: string }>;
		details: { runId: string; trustTier?: string; tainted?: boolean; taintSources?: string[] };
	};

	const curatedP = subagent.execute(
		"c1",
		{ bot: "curated", task: "GEO", playbook: "review" },
		undefined,
		undefined,
		host.ctx,
	);
	await vi.waitFor(() => expect(sessions.has("curated")).toBe(true));
	must(sessions.get("curated")).emit({
		type: "tool_execution_start",
		toolName: "bio_db",
		args: { id: "GSE9" },
	});
	await must(sessions.get("curated")).finish("succeeded", "curated summary");
	const curatedRes = (await curatedP) as Res;
	expect(curatedRes.details).toMatchObject({ trustTier: "curated_api", taintSources: ["bio_db"] });
	expect(curatedRes.details.tainted).toBeUndefined();
	expect(curatedRes.content[0]?.text).not.toContain(UNTRUSTED_CHILD_DATA_START);
	expect(readRunRecord(curatedRes.details.runId)?.trustTier).toBe("curated_api");

	const mixedP = subagent.execute(
		"c2",
		{ bot: "mixed", task: "GEO+PDF", playbook: "review" },
		undefined,
		undefined,
		host.ctx,
	);
	await vi.waitFor(() => expect(sessions.has("mixed")).toBe(true));
	must(sessions.get("mixed")).emit({
		type: "tool_execution_start",
		toolName: "bio_db",
		args: { id: "GSE9" },
	});
	must(sessions.get("mixed")).emit({
		type: "tool_execution_start",
		toolName: "read",
		args: { path: "a.pdf" },
	});
	await must(sessions.get("mixed")).finish("succeeded", "mixed summary");
	const mixedRes = (await mixedP) as Res;
	expect(mixedRes.details).toMatchObject({
		trustTier: "untrusted",
		tainted: true,
		taintSources: ["bio_db", "read"],
	});
	expect(mixedRes.content[0]?.text).toContain(UNTRUSTED_CHILD_DATA_START);
	expect(readRunRecord(mixedRes.details.runId)?.tainted).toBe(true);
});

it("slims bot_report JSON schema by >= 40% while preserving full field contract", () => {
	const bytes = Buffer.byteLength(JSON.stringify(botReportParameters), "utf8");
	expect(bytes).toBeLessThanOrEqual(Math.floor(4798 * 0.6));
	expect(botReportParameters.required).toEqual(["outcome", "summary"]);
	expect(Object.keys(botReportParameters.properties)).toEqual(
		expect.arrayContaining([
			...["outcome", "summary", "body", "verdict", "to", "artifacts", "checksRun", "reportPath", "itemId"],
			...["blockingReason", "openQuestions", "nextAction", "evidence", "findings", "candidates", "steps"],
			...["reviewedFiles", "expectedSteps"],
		]),
	);
});
