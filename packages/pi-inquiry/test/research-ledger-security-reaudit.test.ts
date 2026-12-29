import { execFileSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import inquiryExtension from "../src/index.js";
import { computeTrackedFileDigest, FULL_SHA256_MAX_BYTES } from "../src/research-ledger-digest.js";
import { evaluateLedgerFreshness } from "../src/research-ledger-freshness.js";
import {
	BOT_HANDOFF_RECORDED_TOPIC,
	BOT_RECEIPT_TOPIC,
	RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE,
	RESEARCH_LEDGER_SUMMARY_TOPIC,
	validateResearchLedger,
} from "../src/research-ledger-schema.js";
import { applyHumanReview } from "../src/research-ledger-scope.js";
import {
	clearResearchLedgerCache,
	createEmptyResearchLedger,
	readResearchLedger,
	resolveResearchLedgerPath,
} from "../src/research-ledger-store.js";

function createFakePi() {
	const tools = new Map<string, ToolDefinition>();
	const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	const pi = {
		registerTool: (def: ToolDefinition) => tools.set(def.name, def),
		on: (name: string, fn: (...args: unknown[]) => unknown) => {
			hooks.set(name, [...(hooks.get(name) ?? []), fn]);
		},
		appendEntry: () => undefined,
		events: {
			on(topic: string, fn: (payload: unknown) => void) {
				listeners.set(topic, [...(listeners.get(topic) ?? []), fn]);
				return () => {
					const cur = listeners.get(topic);
					const idx = cur ? cur.indexOf(fn) : -1;
					if (cur && idx >= 0) cur.splice(idx, 1);
				};
			},
			emit(topic: string, payload: unknown) {
				for (const fn of [...(listeners.get(topic) ?? [])]) fn(payload);
			},
		},
	} as unknown as ExtensionAPI;
	return { pi, tools, hooks };
}

function fakeCtx(cwd: string, trusted?: boolean): ExtensionToolContext {
	return {
		cwd,
		...(trusted !== undefined ? { isProjectTrusted: () => trusted } : {}),
		sessionManager: { getSessionId: () => "sess-reaudit-1" },
	} as unknown as ExtensionToolContext;
}

const env = { workspaceDir: "" };

beforeEach(() => {
	clearResearchLedgerCache();
	env.workspaceDir = mkdtempSync(join(tmpdir(), "pi-inquiry-reaudit-"));
});

afterEach(() => {
	clearResearchLedgerCache();
	rmSync(env.workspaceDir, { recursive: true, force: true });
});

it("Gap 1: handles FIFO non-blocking via O_NONBLOCK and exact 8 MiB boundary without off-by-one", async () => {
	const dir = env.workspaceDir;
	mkdirSync(join(dir, "data"), { recursive: true });
	const fifoPath = join(dir, "data/pipe.fifo");
	execFileSync("mkfifo", [fifoPath]);
	const fifoStart = performance.now();
	const fifoDigest = await computeTrackedFileDigest(dir, "data/pipe.fifo", "input_data");
	expect(fifoDigest).toBeNull();
	expect(performance.now() - fifoStart).toBeLessThan(200);

	const exactFile = join(dir, "data/exact8m.bin");
	const fd = openSync(exactFile, "w+");
	writeSync(fd, Buffer.from("Z"), 0, 1, FULL_SHA256_MAX_BYTES - 1);
	closeSync(fd);
	const exactDigest = await computeTrackedFileDigest(dir, "data/exact8m.bin", "input_data");
	expect(exactDigest?.mode).toBe("full_sha256");
	expect(exactDigest?.sizeBytes).toBe(FULL_SHA256_MAX_BYTES);

	const overFile = join(dir, "data/over8m.bin");
	const fd2 = openSync(overFile, "w+");
	writeSync(fd2, Buffer.from("Z"), 0, 1, FULL_SHA256_MAX_BYTES);
	closeSync(fd2);
	const overDigest = await computeTrackedFileDigest(dir, "data/over8m.bin", "input_data");
	expect(overDigest?.mode).toBe("bounded_header");
	expect(overDigest?.sizeBytes).toBe(FULL_SHA256_MAX_BYTES + 1);
});

it("Gap 2: denies unrelated execution credit for empty/unmatched scriptPaths and enforces failure override", async () => {
	const dir = env.workspaceDir;
	mkdirSync(join(dir, "scripts"), { recursive: true });
	writeFileSync(join(dir, "scripts/other.py"), "print('ok')\n");
	writeFileSync(join(dir, "scripts/flaky.py"), "print('flaky')\n");

	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, ctx);
	const tool = fake.tools.get("research_ledger") as ToolDefinition;
	const toolResultHook = fake.hooks.get("tool_result")?.[0];
	const agentEndHook = fake.hooks.get("agent_end")?.[0];

	// Run scripts/other.py (passes), then record finding with EMPTY scriptPaths -> must stay "unknown" even after agent_end
	toolResultHook?.({
		toolName: "bash",
		isError: false,
		input: { command: "python3 scripts/other.py" },
		content: [{ type: "text", text: "p-val=0.001" }],
	});
	const r1 = (await tool.execute(
		"rf-empty",
		{ action: "record_finding", claim: "No scripts linked", verdictClass: "exploratory" },
		undefined,
		undefined,
		ctx,
	)) as { details: { finding: { facts: { execution: string } } } };
	expect(r1.details.finding.facts.execution).toBe("unknown");
	await agentEndHook?.({}, ctx);
	const afterFlush = await readResearchLedger(dir);
	expect(afterFlush?.findings[0]?.facts?.execution).toBe("unknown");

	// Turn 2: scripts/flaky.py fails first then passes -> failure ALWAYS overrides pass
	toolResultHook?.({ toolName: "bash", isError: true, input: { command: "python3 scripts/flaky.py" } });
	toolResultHook?.({ toolName: "bash", isError: false, input: { command: "python3 scripts/flaky.py" } });
	const r2 = (await tool.execute(
		"rf-flaky",
		{
			action: "record_finding",
			claim: "Flaky run",
			verdictClass: "exploratory",
			scriptPaths: ["scripts/flaky.py"],
		},
		undefined,
		undefined,
		ctx,
	)) as { details: { finding: { facts: { execution: string } } } };
	expect(r2.details.finding.facts.execution).toBe("failed");
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("Gap 3: rejects prototype-inherited fields on schema validation, applyHumanReview, and bot receipt", async () => {
	const dir = env.workspaceDir;
	const base = createEmptyResearchLedger(dir);
	const inheritedWaiver = Object.create({
		waivedBy: "human",
		forScopeVersion: 1,
		reason: "ok",
		waivedAt: "2026-01-01",
	});
	expect(() =>
		validateResearchLedger({
			...base,
			findings: [
				{
					id: "F001",
					claim: "x",
					verdictClass: "exploratory",
					citations: [],
					createdAt: "2026-01-01",
					scopeWaiver: inheritedWaiver,
				},
			],
		}),
	).toThrow(/scopeWaiver/);

	const inheritedFacts = Object.create({
		execution: "passed",
		artifact: "verified",
		domainCheck: "signal",
		explanation: "draft",
	});
	expect(() =>
		validateResearchLedger({
			...base,
			findings: [
				{
					id: "F001",
					claim: "x",
					verdictClass: "exploratory",
					citations: [],
					createdAt: "2026-01-01",
					facts: inheritedFacts,
				},
			],
		}),
	).toThrow(/facts\.execution/);

	const withFinding = {
		...base,
		findings: [
			{
				id: "F001",
				claim: "x",
				verdictClass: "exploratory" as const,
				citations: [],
				createdAt: "2026-01-01",
			},
		],
	};
	const protoReviewInput = Object.assign(
		Object.create({ dataVerified: true, interpretationEndorsed: true }),
		{ findingId: "F001" },
	);
	const reviewed = await applyHumanReview(dir, withFinding, protoReviewInput);
	expect(reviewed.finding.humanReview?.dataVerified).toBeUndefined();
	expect(reviewed.finding.humanReview?.interpretationEndorsed).toBeUndefined();
});

it("Gap 4: guards untrusted workspaces and tmpdir on context hook and summary topic", async () => {
	const dir = env.workspaceDir;
	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const trustedCtx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, trustedCtx);
	const tool = fake.tools.get("research_ledger") as ToolDefinition;
	await tool.execute(
		"h1",
		{ action: "add_hypothesis", statement: "Sensitive hypothesis" },
		undefined,
		undefined,
		trustedCtx,
	);

	const contextHook = fake.hooks.get("context")?.[0];
	const untrustedCtx = fakeCtx(dir, false);
	const injectedUntrusted = await contextHook?.(
		{
			messages: [
				{ role: "user", content: "hi" },
				{ role: "custom", customType: RESEARCH_LEDGER_CONTEXT_CUSTOM_TYPE, content: "stale" },
			],
		},
		untrustedCtx,
	);
	expect((injectedUntrusted as { messages: unknown[] })?.messages).toHaveLength(1);
	expect(
		await contextHook?.({ messages: [{ role: "user", content: "hi" }] }, fakeCtx(tmpdir(), true)),
	).toBeUndefined();

	// Re-start session as untrusted and verify RESEARCH_LEDGER_SUMMARY_TOPIC returns null
	fake.hooks.get("session_start")?.[0]?.({}, untrustedCtx);
	let replyPromise: Promise<{ v: number; summary: string | null; ledger: unknown }> | undefined;
	fake.pi.events.emit(RESEARCH_LEDGER_SUMMARY_TOPIC, {
		v: 1,
		reply: (p: Promise<{ v: number; summary: string | null; ledger: unknown }>) => {
			replyPromise = p;
		},
	});
	const reply = await replyPromise;
	expect(reply).toMatchObject({ v: 1, summary: null, ledger: null });
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("Gap 5: requires v===2, trusted role (analysis/review), outcome===succeeded, verdict===pass, nullPassed===true for receipt promotion", async () => {
	const dir = env.workspaceDir;
	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, ctx);
	const agentEndHook = fake.hooks.get("agent_end")?.[0];

	// 1. Wrong version v: 1 -> ignored completely
	fake.pi.events.emit(BOT_RECEIPT_TOPIC, {
		v: 1,
		botId: "analysis",
		outcome: "succeeded",
		verdict: "pass",
		scientificVerdict: "signal_detected",
		nullComparison: { passed: true, permutations: 50 },
	});
	await agentEndHook?.({}, ctx);
	expect(existsSync(resolveResearchLedgerPath(dir))).toBe(false);

	// 2. Prototype-inherited v: 2 -> ignored completely
	fake.pi.events.emit(
		BOT_RECEIPT_TOPIC,
		Object.create({
			v: 2,
			botId: "analysis",
			outcome: "succeeded",
			verdict: "pass",
			scientificVerdict: "signal_detected",
			nullComparison: { passed: true, permutations: 50 },
		}),
	);
	await agentEndHook?.({}, ctx);
	expect(existsSync(resolveResearchLedgerPath(dir))).toBe(false);

	// 3. Untrusted bot role ("literature") -> finding captured, NO verdict promotion
	fake.pi.events.emit(BOT_RECEIPT_TOPIC, {
		v: 2,
		from: "literature",
		botId: "analysis",
		outcome: "succeeded",
		verdict: "pass",
		scientificVerdict: "signal_detected",
		nullComparison: { passed: true, permutations: 50 },
		summary: "Canonical from must outrank alias botId",
	});
	await agentEndHook?.({}, ctx);
	expect((await readResearchLedger(dir))?.currentVerdict).toBe("not_tested");

	// 3b. Untrusted/failed handoff cannot promote no_signal_detected either
	fake.pi.events.emit(BOT_HANDOFF_RECORDED_TOPIC, {
		from: "literature",
		outcome: "failed",
		verdict: "fail",
		scientificVerdict: "no_signal_detected",
		summary: "Failed untrusted handoff",
	});
	await agentEndHook?.({}, ctx);
	expect((await readResearchLedger(dir))?.currentVerdict).toBe("not_tested");

	// 4. Trusted role ("analysis") + v:2 + outcome:"succeeded" + verdict:"pass" + nullPassed:true -> promotes!
	fake.pi.events.emit(BOT_RECEIPT_TOPIC, {
		v: 2,
		from: "analysis",
		outcome: "succeeded",
		verdict: "pass",
		scientificVerdict: "signal_detected",
		nullComparison: { passed: true, permutations: 50 },
		summary: "Verified analysis receipt",
	});
	await agentEndHook?.({}, ctx);
	expect((await readResearchLedger(dir))?.currentVerdict).toBe("signal_detected");
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("R2: blocks stdout-only script spoofing and inherited waiver/review in freshness", async () => {
	const dir = env.workspaceDir;
	mkdirSync(join(dir, "scripts"), { recursive: true });
	writeFileSync(join(dir, "scripts/spoof.py"), "print('never ran')\n");
	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, ctx);
	fake.hooks.get("tool_result")?.[0]?.({
		toolName: "bash",
		isError: false,
		input: { command: "echo done" },
		content: [{ type: "text", text: "mentioned scripts/spoof.py in stdout p-val=0.01" }],
	});
	const tool = fake.tools.get("research_ledger") as ToolDefinition;
	const r = (await tool.execute(
		"rf-spoof",
		{
			action: "record_finding",
			claim: "Stdout spoof",
			verdictClass: "exploratory",
			scriptPaths: ["scripts/spoof.py"],
		},
		undefined,
		undefined,
		ctx,
	)) as { details: { finding: { facts: { execution: string } } } };
	expect(r.details.finding.facts.execution).toBe("unknown");

	const protoFinding = Object.assign(
		Object.create({
			scopeWaiver: { waivedBy: "human", forScopeVersion: 1, reason: "inherited", waivedAt: "2026-01-01" },
			humanReview: { dataVerified: true, reviewedAtScopeVersion: 1 },
		}),
		{ id: "F001", claim: "x", verdictClass: "exploratory", citations: [], createdAt: "2026-01-01" },
	);
	const normalized = validateResearchLedger({
		...createEmptyResearchLedger(dir),
		activeScope: {
			scopeVersion: 1,
			cohortLabel: "v1",
			manifestFiles: [],
			manifestHash: "a".repeat(64),
			updatedAt: "2026-01-01",
		},
		findings: [protoFinding],
	});
	expect(Object.hasOwn(normalized.findings[0] as object, "scopeWaiver")).toBe(false);
	const report = await evaluateLedgerFreshness(dir, { ...normalized, findings: [protoFinding] });
	expect(report.freshnessByFindingId.F001?.scopeStatus).toBe("scope_drift");
	await fake.hooks.get("session_shutdown")?.[0]?.();
});
