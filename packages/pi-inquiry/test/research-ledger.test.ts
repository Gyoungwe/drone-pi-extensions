import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SessionLiteratureCache } from "../src/citation-grounding.js";
import inquiryExtension from "../src/index.js";
import inquiryReadOnlyExtension from "../src/index.readonly.js";
import {
	RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE,
	RESEARCH_LEDGER_SUMMARY_TOPIC,
	RESEARCH_LEDGER_UPDATED_TOPIC,
	validateLedgerRelativePath,
} from "../src/research-ledger-schema.js";
import {
	clearResearchLedgerCache,
	formatResearchLedgerContext,
	readResearchLedger,
	resolveResearchLedgerPath,
} from "../src/research-ledger-store.js";
import { createResearchLedgerTool } from "../src/research-ledger-tool.js";

function createFakePi() {
	const tools = new Map<string, ToolDefinition>();
	const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const eventListeners = new Map<string, Array<(payload: unknown) => void>>();
	const emitted: Array<{ topic: string; payload: unknown }> = [];

	const pi = {
		registerTool(def: ToolDefinition) {
			tools.set(def.name, def);
		},
		on(name: string, fn: (...args: unknown[]) => unknown) {
			const list = hooks.get(name) ?? [];
			list.push(fn);
			hooks.set(name, list);
		},
		appendEntry: () => undefined,
		events: {
			on(topic: string, fn: (payload: unknown) => void) {
				const list = eventListeners.get(topic) ?? [];
				list.push(fn);
				eventListeners.set(topic, list);
				return () => {
					const cur = eventListeners.get(topic);
					if (!cur) return;
					const idx = cur.indexOf(fn);
					if (idx >= 0) cur.splice(idx, 1);
				};
			},
			emit(topic: string, payload: unknown) {
				emitted.push({ topic, payload });
				for (const fn of [...(eventListeners.get(topic) ?? [])]) fn(payload);
			},
		},
	} as unknown as ExtensionAPI;

	return { pi, tools, hooks, emitted };
}

function fakeCtx(cwd: string): ExtensionToolContext {
	return {
		cwd,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "sess-ledger-1" },
	} as unknown as ExtensionToolContext;
}

const testEnv = { workspaceDir: "" };

beforeEach(() => {
	clearResearchLedgerCache();
	testEnv.workspaceDir = mkdtempSync(join(tmpdir(), "pi-inquiry-research-ledger-"));
});

afterEach(() => {
	clearResearchLedgerCache();
	rmSync(testEnv.workspaceDir, { recursive: true, force: true });
});

it("manages hypothesis state machine and rejects missing rejectionReason", async () => {
	const fake = createFakePi();
	const tool = createResearchLedgerTool({
		pi: fake.pi,
		sessionCache: new SessionLiteratureCache(),
	});
	const ctx = fakeCtx(testEnv.workspaceDir);

	const h1 = (await tool.execute(
		"t1",
		{
			action: "add_hypothesis",
			statement: "Gene X expression increases",
			independentUnit: "n=6 donors",
		},
		undefined,
		undefined,
		ctx,
	)) as { details: { hypothesis: { id: string; status: string } } };
	expect(h1.details.hypothesis).toMatchObject({ id: "H001", status: "pending" });

	await expect(
		tool.execute(
			"t2",
			{ action: "update_hypothesis", hypothesisId: "H001", status: "rejected" },
			undefined,
			undefined,
			ctx,
		),
	).rejects.toThrow(/rejectionReason is required/);

	const rejected = (await tool.execute(
		"t3",
		{
			action: "update_hypothesis",
			hypothesisId: "H001",
			status: "rejected",
			rejectionReason: "Empirical null permutation p = 0.41",
		},
		undefined,
		undefined,
		ctx,
	)) as { details: { hypothesis: { status: string; rejectionReason: string } } };
	expect(rejected.details.hypothesis.status).toBe("rejected");
});

it("rejects path traversal and ASCII control characters, and verifies citations synchronously", async () => {
	for (const bad of [
		"scripts/a\nb.py",
		"scripts/a\rb.py",
		"scripts/a\tb.py",
		"scripts/a\u001bb.py",
		"scripts/a\u0000b.py",
		"scripts/a\u007fb.py",
	]) {
		expect(() => validateLedgerRelativePath(bad, "scriptPath")).toThrow(/control characters/);
	}

	const fake = createFakePi();
	const cache = new SessionLiteratureCache();
	cache.set("doi:10.1000/test", "Gene X increased 2.1-fold in donor cohort.");
	const tool = createResearchLedgerTool({ pi: fake.pi, sessionCache: cache });
	const ctx = fakeCtx(testEnv.workspaceDir);

	await expect(
		tool.execute(
			"t4",
			{
				action: "record_finding",
				claim: "Bad path",
				verdictClass: "exploratory",
				scriptPaths: ["../escape.py"],
			},
			undefined,
			undefined,
			ctx,
		),
	).rejects.toThrow(/path segments/);

	const finding = (await tool.execute(
		"t5",
		{
			action: "record_finding",
			claim: "Gene X showed 2.1-fold increase",
			verdictClass: "supported",
			scriptPaths: ["scripts/analyze.py"],
			figurePaths: ["figures/fig1.png"],
			citations: [
				{ refId: "doi:10.1000/test", snippet: "Gene X increased 2.1-fold in donor cohort." },
				{ refId: "doi:10.1000/test", snippet: "Gene X decreased 2.1-fold in donor cohort." },
			],
		},
		undefined,
		undefined,
		ctx,
	)) as {
		details: {
			finding: { id: string; citations: Array<{ validationStatus: string }> };
			citationWarnings: string[];
		};
	};
	expect(finding.details.finding.id).toBe("F001");
	expect(finding.details.finding.citations.map((c) => c.validationStatus)).toEqual(["verified", "mismatch"]);
	expect(finding.details.citationWarnings).toHaveLength(1);
});

it("enforces verdict gate requiring null check or verdictRationale and evicts cache on deletion", async () => {
	const fake = createFakePi();
	const tool = createResearchLedgerTool({
		pi: fake.pi,
		sessionCache: new SessionLiteratureCache(),
	});
	const ctx = fakeCtx(testEnv.workspaceDir);

	await expect(
		tool.execute(
			"t6",
			{ action: "set_verdict", currentVerdict: "signal_detected" },
			undefined,
			undefined,
			ctx,
		),
	).rejects.toThrow(/verdictRationale/);

	await tool.execute(
		"t7",
		{
			action: "record_null_check",
			independentUnit: "n=6 donors",
			method: "label_permutation",
			permutations: 20,
			empiricalP: 0.02,
			passed: true,
		},
		undefined,
		undefined,
		ctx,
	);
	await tool.execute(
		"t8",
		{ action: "set_verdict", currentVerdict: "signal_detected" },
		undefined,
		undefined,
		ctx,
	);

	expect(fake.emitted.some((e) => e.topic === RESEARCH_LEDGER_UPDATED_TOPIC)).toBe(true);
	const persisted = await readResearchLedger(testEnv.workspaceDir);
	expect(persisted?.currentVerdict).toBe("signal_detected");
	expect(persisted?.nullChecks[0]?.id).toBe("N001");

	rmSync(resolveResearchLedgerPath(testEnv.workspaceDir));
	expect(await readResearchLedger(testEnv.workspaceDir)).toBeNull();
});

it("blocks all write actions on read-only entry and supports concurrent locked writes", async () => {
	const fakeRo = createFakePi();
	await inquiryReadOnlyExtension(fakeRo.pi, {
		stateDirectory: join(testEnv.workspaceDir, "state-ro"),
	});
	const roTool = fakeRo.tools.get("research_ledger_read");
	const ctx = fakeCtx(testEnv.workspaceDir);

	await expect(
		roTool?.execute(
			"ro-w",
			{ action: "add_hypothesis", statement: "Should fail" },
			undefined,
			undefined,
			ctx,
		),
	).rejects.toThrow(/read-only/);

	const fakeRw = createFakePi();
	const rwTool = createResearchLedgerTool({
		pi: fakeRw.pi,
		sessionCache: new SessionLiteratureCache(),
	});
	await Promise.all(
		Array.from({ length: 6 }, (_, i) =>
			rwTool.execute(
				"cw",
				{ action: "add_hypothesis", statement: `Concurrent hypothesis ${i}` },
				undefined,
				undefined,
				ctx,
			),
		),
	);
	const ledger = await readResearchLedger(testEnv.workspaceDir);
	expect(ledger?.hypotheses.map((h) => h.id)).toEqual(["H001", "H002", "H003", "H004", "H005", "H006"]);

	const roSummary = (await roTool?.execute("ro-r", { action: "summary" }, undefined, undefined, ctx)) as {
		details: { counts: { hypotheses: number } };
	};
	expect(roSummary.details.counts.hypotheses).toBe(6);
});

it("caps context injection <= 1200 chars prioritizing rejected hypotheses and answers summary topic", async () => {
	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(testEnv.workspaceDir, "state-rw") });
	const ctx = fakeCtx(testEnv.workspaceDir);
	const contextHook = fake.hooks.get("context")?.[0];
	expect(await contextHook?.({ messages: [{ role: "user", content: "hi" }] }, ctx)).toBeUndefined();

	const tool = fake.tools.get("research_ledger");
	for (let i = 1; i <= 8; i += 1) {
		await tool?.execute(
			`h-${i}`,
			{ action: "add_hypothesis", statement: `Rejected ${i}: ${"x".repeat(120)}` },
			undefined,
			undefined,
			ctx,
		);
		await tool?.execute(
			`u-${i}`,
			{
				action: "update_hypothesis",
				hypothesisId: `H${String(i).padStart(3, "0")}`,
				status: "rejected",
				rejectionReason: `Null fail #${i}: ${"r".repeat(90)}`,
			},
			undefined,
			undefined,
			ctx,
		);
	}
	for (let i = 9; i <= 12; i += 1) {
		await tool?.execute(
			`a-${i}`,
			{ action: "add_hypothesis", statement: `Active ${i}: ${"y".repeat(120)}` },
			undefined,
			undefined,
			ctx,
		);
	}

	const injected = (await contextHook?.({ messages: [{ role: "user", content: "hi" }] }, ctx)) as {
		messages: Array<{ customType?: string; content?: string; display?: boolean }>;
	};
	const customMsg = injected.messages.find((m) => m.customType === RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE);
	expect(customMsg?.display).toBe(false);
	expect(customMsg?.content).toContain("✗ H001:");
	expect(customMsg?.content).toContain("DO NOT RETRY:");
	expect((customMsg?.content ?? "").length).toBeLessThanOrEqual(1200);
	expect(formatResearchLedgerContext(null)).toBeNull();

	fake.hooks.get("session_start")?.[0]?.({}, ctx);
	let replyPromise: Promise<{ v: number; summary: string | null }> | undefined;
	fake.pi.events.emit(RESEARCH_LEDGER_SUMMARY_TOPIC, {
		v: 1,
		maxChars: 600,
		reply: (p: Promise<{ v: number; summary: string | null }>) => {
			replyPromise = p;
		},
	});
	const reply = await replyPromise;
	expect(reply?.v).toBe(1);
	expect((reply?.summary ?? "").length).toBeLessThanOrEqual(600);
	await fake.hooks.get("session_shutdown")?.[0]?.();
});
