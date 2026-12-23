import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOT_EVENTS, type BudgetExtensionEventAck } from "../src/events.js";
import { attachBudgetExtensionListener, extendRootBudget } from "../src/runtime/budget-guard.js";
import { resetDispatchesForTests } from "../src/runtime/dispatch-coordinator.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { writeRunRecord } from "../src/store/runs.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import { createFakeHost } from "./fake-host.js";

const NOW_MS = Date.parse("2026-12-23T14:35:00.000Z");
const env = { root: "", agentDir: "" };

beforeEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	env.root = mkdtempSync(join(tmpdir(), "i580-w1a-f3-"));
	env.agentDir = join(env.root, "agent");
	mkdirSync(join(env.agentDir, "agents"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", env.agentDir);
});

afterEach(() => {
	resetRuntimeStateForTests();
	resetDispatchesForTests();
	vi.unstubAllEnvs();
	rmSync(env.root, { recursive: true, force: true });
});

function emitExtension(
	host: ReturnType<typeof createFakeHost>,
	payload: Record<string, unknown>,
): BudgetExtensionEventAck[] {
	const acks: BudgetExtensionEventAck[] = [];
	host.pi.events.emit(BOT_EVENTS.budgetExtensionRequest, {
		...payload,
		reply: (ack: BudgetExtensionEventAck) => acks.push(ack),
	});
	return acks;
}

function seedPersistedVictimRun() {
	const db = openPlanDb({ agentDir: env.agentDir, backend: "sqlite" });
	try {
		new ResearchPlanScheduler({ db, projectDir: env.root, now: () => NOW_MS }).createPlan({
			planId: "plan-victim",
			swarmId: "s-victim",
			title: "Victim",
			rootBudgetLimit: 100_000,
			tickets: [{ ticketId: "T1", kind: "task", title: "Victim" }],
		});
	} finally {
		db.close();
	}
	writeRunRecord(
		{
			v: 1,
			runId: "run-victim-1",
			dispatchId: "disp-victim-1",
			rootRunId: "root-victim-persisted",
			sessionId: "child-victim-1",
			parentSessionId: "main-victim",
			from: "main",
			to: "worker",
			depth: 1,
			round: 1,
			status: "completed",
			state: "finished",
			revision: 0,
			cwd: env.root,
			task: "victim task",
			planId: "plan-victim",
			tokenUsage: 10_000,
			startedAt: new Date(NOW_MS).toISOString(),
		},
		env.agentDir,
	);
}

it("F3: fails closed on unknown or unloaded persisted foreign rootRunId, and allows owner reload", () => {
	const host = createFakeHost({ cwd: env.root, sessionId: "main-f3" });
	attachBudgetExtensionListener(host.pi.events, env.agentDir);
	seedPersistedVictimRun();
	expect(getRuntimeState().rootCounters.has("root-victim-persisted")).toBe(false);

	// Unknown rootRunId must fail closed.
	expect(
		emitExtension(host, {
			v: 1,
			sessionId: "main-attacker",
			approved: true,
			deltaTokens: 1_000_000,
			rootRunId: "root-nonexistent",
			agentDir: env.agentDir,
		})[0],
	).toMatchObject({ ok: false, error: expect.stringMatching(/rootRunId/i) });

	// Unloaded persisted foreign rootRunId must fail closed without extending attacker or plan budget.
	expect(
		emitExtension(host, {
			v: 1,
			sessionId: "main-attacker",
			approved: true,
			deltaTokens: 1_000_000,
			rootRunId: "root-victim-persisted",
			planId: "plan-victim",
			agentDir: env.agentDir,
		})[0],
	).toMatchObject({ ok: false, error: expect.stringMatching(/rootRunId/i) });
	expect(getRuntimeState().sessionBudgetExtensions.get("main-attacker")).toBeUndefined();
	const victimDb = openPlanDb({ agentDir: env.agentDir });
	try {
		expect(victimDb.getPlan("plan-victim")?.rootBudgetLimit).toBe(100_000);
	} finally {
		victimDb.close();
	}

	// Owner session reloading an unloaded persisted rootRunId succeeds.
	expect(
		emitExtension(host, {
			v: 1,
			sessionId: "main-victim",
			approved: true,
			deltaTokens: 200_000,
			rootRunId: "root-victim-persisted",
			planId: "plan-victim",
			agentDir: env.agentDir,
		})[0],
	).toMatchObject({
		ok: true,
		result: { sessionId: "main-victim", updatedRootRunIds: ["root-victim-persisted"] },
	});
});

it("F3: fails closed on malformed tainted and taintSources payloads", () => {
	const host = createFakeHost({ cwd: env.root, sessionId: "main-taint-f3" });
	attachBudgetExtensionListener(host.pi.events, env.agentDir);

	const cases: Array<[string, Record<string, unknown>, RegExp]> = [
		["tainted string", { tainted: "true" }, /tainted must be a boolean/i],
		["tainted number", { tainted: 1 }, /tainted must be a boolean/i],
		["tainted null", { tainted: null }, /tainted must be a boolean/i],
		[
			"taintSources object element",
			{ taintSources: [{ source: "web_search" }] },
			/taintSources must be an array of strings/i,
		],
		["taintSources number element", { taintSources: [123] }, /taintSources must be an array of strings/i],
		["taintSources string", { taintSources: "web_search" }, /taintSources must be an array of strings/i],
	];

	for (const [label, extra, pattern] of cases) {
		const ack = emitExtension(host, {
			v: 1,
			sessionId: "main-taint-f3",
			approved: true,
			deltaTokens: 500_000,
			...extra,
		})[0];
		expect(ack?.ok, label).toBe(false);
		expect(ack && !ack.ok ? ack.error : "", label).toMatch(pattern);
	}
	expect(getRuntimeState().sessionBudgetExtensions.get("main-taint-f3")).toBeUndefined();

	// Direct extendRootBudget also fails closed on untyped non-string taintSources.
	const badOptions = JSON.parse('{"taintSources":[{"source":"web_search"}]}');
	expect(() => extendRootBudget("main-taint-f3", 1000, badOptions)).toThrow(/tainted/i);
});
