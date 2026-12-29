import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import inquiryExtension from "../src/index.js";
import * as inquiryLib from "../src/lib.js";
import { isTrustedProjectWorkspace } from "../src/research-ledger-auto-capture.js";
import {
	computeTrackedFileDigest,
	evaluateLedgerFreshness,
	scanMetadataTablePaths,
} from "../src/research-ledger-freshness.js";
import { DRIFT_GUARD_LINE, formatResearchLedgerContext } from "../src/research-ledger-read.js";
import { BOT_RECEIPT_TOPIC, validateResearchLedger } from "../src/research-ledger-schema.js";
import { applyHumanReview, applyScopeWaiver, setResearchScope } from "../src/research-ledger-scope.js";
import {
	clearResearchLedgerCache,
	mutateResearchLedger,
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

function fakeCtx(cwd: string, trusted?: boolean, sessionId = "sess-sec-1"): ExtensionToolContext {
	return {
		cwd,
		...(trusted !== undefined ? { isProjectTrusted: () => trusted } : {}),
		sessionManager: { getSessionId: () => sessionId },
	} as unknown as ExtensionToolContext;
}

const env = { workspaceDir: "", outsideDir: "" };

beforeEach(() => {
	clearResearchLedgerCache();
	env.workspaceDir = mkdtempSync(join(tmpdir(), "pi-inquiry-sec-ws-"));
	env.outsideDir = mkdtempSync(join(tmpdir(), "pi-inquiry-sec-ws-evil-"));
});

afterEach(() => {
	clearResearchLedgerCache();
	rmSync(env.workspaceDir, { recursive: true, force: true });
	rmSync(env.outsideDir, { recursive: true, force: true });
});

it("T5a: exports host helpers only in lib and rejects unknown actions + tampered schema values", async () => {
	expect(typeof inquiryLib.applyHumanReview).toBe("function");
	expect(typeof inquiryLib.applyScopeWaiver).toBe("function");
	const dir = env.workspaceDir;
	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, ctx);
	const tool = fake.tools.get("research_ledger") as ToolDefinition;

	await expect(
		tool.execute("a1", { action: "apply_human_review", findingId: "F001" }, undefined, undefined, ctx),
	).rejects.toThrow(/Unknown research_ledger action/);
	await expect(
		tool.execute("a2", { action: "waive_scope_drift", findingId: "F001" }, undefined, undefined, ctx),
	).rejects.toThrow(/Unknown research_ledger action/);

	await tool.execute(
		"rf-0",
		{ action: "record_finding", claim: "Baseline", verdictClass: "exploratory" },
		undefined,
		undefined,
		ctx,
	);
	const ledger = await readResearchLedger(dir);
	expect(() =>
		validateResearchLedger({
			...ledger,
			findings: [{ ...ledger?.findings[0], facts: { ...ledger?.findings[0]?.facts, explanation: "proven" } }],
		}),
	).toThrow(/facts\.explanation/);
	expect(() =>
		validateResearchLedger({
			...ledger,
			findings: [
				{
					...ledger?.findings[0],
					scopeWaiver: { forScopeVersion: 1, reason: "forged", waivedAt: "2026-01-01", waivedBy: "agent" },
				},
			],
		}),
	).toThrow(/scopeWaiver/);
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("T5b: blocks case-variant explanation, prototype keys, and unrelated script execution spoofing", async () => {
	const dir = env.workspaceDir;
	mkdirSync(join(dir, "scripts"), { recursive: true });
	writeFileSync(join(dir, "scripts/good.py"), "print('ok')\n");
	writeFileSync(join(dir, "scripts/never_ran.py"), "print('nope')\n");
	writeFileSync(join(dir, "scripts/bad.py"), "raise SystemExit(1)\n");

	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, ctx);
	const tool = fake.tools.get("research_ledger") as ToolDefinition;
	const toolResultHook = fake.hooks.get("tool_result")?.[0];

	toolResultHook?.({ toolName: "bash", isError: false, input: { command: "python3 scripts/good.py" } });
	toolResultHook?.({ toolName: "bash", isError: true, input: { command: "python3 scripts/bad.py" } });

	const protoPayload = Object.assign(
		Object.create({ humanReview: { dataVerified: true }, scopeWaiver: { waivedBy: "human" } }),
		{
			action: "record_finding",
			claim: "Spoof execution and explanation",
			verdictClass: "exploratory",
			scriptPaths: ["scripts/never_ran.py"],
			execution: "passed",
			explanation: "PROVEN",
		},
	);
	const r1 = (await tool.execute("rf-1", protoPayload, undefined, undefined, ctx)) as {
		details: { finding: { facts: { execution: string; explanation: string } }; privilegeWarnings: string[] };
	};
	expect(r1.details.finding.facts).toMatchObject({ execution: "unknown", explanation: "draft" });
	expect(r1.details.privilegeWarnings.some((w) => w.includes('execution="passed"'))).toBe(true);

	const r2 = (await tool.execute(
		"rf-2",
		{
			action: "record_finding",
			claim: "Mixed script run",
			verdictClass: "exploratory",
			scriptPaths: ["scripts/good.py", "scripts/bad.py"],
			explanation: "Verified",
		},
		undefined,
		undefined,
		ctx,
	)) as { details: { finding: { facts: { execution: string; explanation: string } } } };
	expect(r2.details.finding.facts).toMatchObject({ execution: "failed", explanation: "draft" });
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("T3 edge cases: waives unscoped findings, handles waived+stale_file, missing_file, and explicit manifestPaths", async () => {
	const dir = env.workspaceDir;
	mkdirSync(join(dir, "results"), { recursive: true });
	mkdirSync(join(dir, "metadata"), { recursive: true });
	writeFileSync(join(dir, "results/out.csv"), "a,b\n1,2\n");
	writeFileSync(join(dir, "results/z_explicit.csv"), "x,y\n3,4\n");
	for (let i = 0; i < 33; i += 1) {
		writeFileSync(join(dir, `metadata/metadata_${String(i).padStart(2, "0")}.csv`), `k,v\n${i},1\n`);
	}

	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, ctx);
	const tool = fake.tools.get("research_ledger") as ToolDefinition;

	await tool.execute(
		"f1",
		{
			action: "record_finding",
			claim: "Pre-scope",
			verdictClass: "exploratory",
			inputPaths: ["results/out.csv"],
		},
		undefined,
		undefined,
		ctx,
	);
	await mutateResearchLedger(dir, (cur) =>
		applyHumanReview(dir, cur, { findingId: "F001", dataVerified: true }).then((o) => ({
			ledger: o.ledger,
			result: o.finding,
		})),
	);
	await mutateResearchLedger(dir, async (cur) => {
		const o = await setResearchScope(dir, cur, {
			cohortLabel: "Cohort v1",
			manifestPaths: ["results/z_explicit.csv"],
		});
		return { ledger: o.ledger, result: o.activeScope };
	});
	const scoped = await readResearchLedger(dir);
	expect(scoped?.activeScope?.manifestFiles.some((f) => f.path === "results/z_explicit.csv")).toBe(true);
	expect(scoped?.activeScope?.manifestFiles.length).toBeLessThanOrEqual(32);
	expect((await evaluateLedgerFreshness(dir, scoped)).freshnessByFindingId.F001?.scopeStatus).toBe(
		"scope_drift",
	);

	await mutateResearchLedger(dir, (cur) => {
		const o = applyScopeWaiver(cur, { findingId: "F001", reason: "Valid for v1" });
		return { ledger: o.ledger, result: o.finding };
	});
	const waived = await evaluateLedgerFreshness(dir, await readResearchLedger(dir));
	expect(waived.freshnessByFindingId.F001?.scopeStatus).toBe("waived");
	expect(waived.humanReviewValidityByFindingId.F001).toBe("current");

	writeFileSync(join(dir, "results/out.csv"), "a,b\n1,999\n");
	const staleWaived = await evaluateLedgerFreshness(dir, await readResearchLedger(dir));
	expect(staleWaived.freshnessByFindingId.F001).toMatchObject({
		fileFreshness: "stale_file",
		scopeStatus: "waived",
	});
	expect(staleWaived.humanReviewValidityByFindingId.F001).toBe("needs_recheck_file");

	rmSync(join(dir, "results/out.csv"));
	const missingEval = await evaluateLedgerFreshness(dir, await readResearchLedger(dir));
	expect(missingEval.freshnessByFindingId.F001?.fileFreshness).toBe("missing_file");
	const ctxText = formatResearchLedgerContext(await readResearchLedger(dir), 1200, missingEval);
	expect(ctxText).toContain("MISSING_FILE: results/out.csv");
	expect(ctxText).toContain(DRIFT_GUARD_LINE);
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("T4 path security: blocks symlinks, symlink loops, skips excluded dirs, and accepts ..dotfile inside root", async () => {
	const dir = env.workspaceDir;
	const outside = env.outsideDir;
	writeFileSync(join(outside, "secret.csv"), "k,v\nsecret,1\n");
	for (const sub of [".git", ".pi", "node_modules", "results/tmp_run1", "a/b/c"]) {
		mkdirSync(join(dir, sub), { recursive: true });
	}
	writeFileSync(join(dir, ".git/metadata.csv"), "x\n");
	writeFileSync(join(dir, ".pi/metadata.csv"), "x\n");
	writeFileSync(join(dir, "node_modules/metadata.csv"), "x\n");
	writeFileSync(join(dir, "results/tmp_run1/metadata.csv"), "x\n");
	writeFileSync(join(dir, "a/b/c/metadata_too_deep.csv"), "x\n");
	writeFileSync(join(dir, "a/b/metadata_depth2.csv"), "x\n");
	writeFileSync(join(dir, "..dotfile.csv"), "ok\n");
	symlinkSync(join(outside, "secret.csv"), join(dir, "file_link.csv"));
	symlinkSync(outside, join(dir, "dir_link"));
	symlinkSync(dir, join(dir, "loop_link"));

	for (const bad of [
		"../escape.csv",
		"/etc/passwd",
		"a\u0000b.csv",
		"file_link.csv",
		"dir_link/secret.csv",
	]) {
		await expect(computeTrackedFileDigest(dir, bad, "input_data")).rejects.toThrow();
	}
	expect((await computeTrackedFileDigest(dir, "..dotfile.csv", "input_data"))?.mode).toBe("full_sha256");
	expect(await scanMetadataTablePaths(dir)).toEqual(["a/b/metadata_depth2.csv"]);
});

it("T2 auto-capture: blocks temp roots, untrusted temp subdirs, coding turns, and cross-session bleed", async () => {
	const dir = env.workspaceDir;
	mkdirSync(join(dir, "src"), { recursive: true });
	mkdirSync(join(dir, "results"), { recursive: true });
	writeFileSync(join(dir, "src/app.py"), "def add(a, b): return a + b\n");
	writeFileSync(join(dir, "results/volcano.png"), "PNG_DATA");

	for (const tempRoot of ["/tmp", "/private/tmp", realpathSync(tmpdir()), "/var/folders/ab/cd1234/T"]) {
		expect(isTrustedProjectWorkspace(tempRoot, fakeCtx(tempRoot, true))).toBe(false);
	}
	expect(isTrustedProjectWorkspace(dir)).toBe(false);

	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctxA = fakeCtx(dir, true, "sess-A");
	fake.hooks.get("session_start")?.[0]?.({}, ctxA);
	const toolResultHook = fake.hooks.get("tool_result")?.[0];
	const agentEndHook = fake.hooks.get("agent_end")?.[0];

	toolResultHook?.({ toolName: "write", isError: false, input: { path: "src/app.py" } });
	toolResultHook?.({
		toolName: "bash",
		isError: false,
		input: { command: "python3 -m pytest" },
		content: [{ type: "text", text: "3 passed in 0.12s" }],
	});
	await agentEndHook?.({}, ctxA);
	expect(existsSync(resolveResearchLedgerPath(dir))).toBe(false);

	toolResultHook?.({
		toolName: "deliver_files",
		isError: false,
		details: {
			files: [
				{ path: join(dir, "results/volcano.png"), relativePath: "results/volcano.png", kind: "figure" },
			],
		},
	});
	const ctxB = fakeCtx(dir, true, "sess-B");
	fake.hooks.get("session_start")?.[0]?.({}, ctxB);
	await agentEndHook?.({}, ctxB);
	expect(existsSync(resolveResearchLedgerPath(dir))).toBe(false);
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("T1 auto-capture: handles real deliver_files relativePath, pi-bots:bot.receipt/v1, and reverse yield order", async () => {
	const dir = env.workspaceDir;
	mkdirSync(join(dir, "results"), { recursive: true });
	writeFileSync(join(dir, "results/volcano.png"), "PNG_DATA");
	writeFileSync(join(dir, "results/deg.csv"), "gene,padj\nTP53,0.001\n");

	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true, "sess-B");
	fake.hooks.get("session_start")?.[0]?.({}, ctx);
	const toolResultHook = fake.hooks.get("tool_result")?.[0];
	const agentEndHook = fake.hooks.get("agent_end")?.[0];
	const ledgerTool = fake.tools.get("research_ledger") as ToolDefinition;
	const deliverPayload = {
		files: [{ path: join(dir, "results/volcano.png"), relativePath: "results/volcano.png", kind: "figure" }],
	};

	toolResultHook?.({ toolName: "deliver_files", isError: false, details: deliverPayload });
	fake.pi.events.emit(BOT_RECEIPT_TOPIC, {
		v: 2,
		scientificVerdict: "signal_detected",
		independentUnit: "n=12 patients",
		nullComparison: { passed: false, permutations: 50, method: "perm", mdeSummary: "MDE=0.4" },
		summary: "Subagent failed null check",
		envelope: { artifacts: [{ path: "results/deg.csv" }] },
	});
	await agentEndHook?.({}, ctx);
	const l1 = await readResearchLedger(dir);
	expect(l1?.findings).toHaveLength(1);
	expect(l1?.currentVerdict).toBe("not_tested");
	expect(l1?.findings[0]?.facts?.domainCheck).toBe("failed");
	expect(l1?.findings[0]?.trackedFiles?.map((t) => t.path).sort()).toEqual([
		"results/deg.csv",
		"results/volcano.png",
	]);
	expect(l1?.nullChecks[0]).toMatchObject({ independentUnit: "n=12 patients", mdeSummary: "MDE=0.4" });

	await ledgerTool.execute(
		"rf-rev",
		{
			action: "record_finding",
			claim: "Explicit before deliver",
			verdictClass: "exploratory",
			figurePaths: ["results/nonexistent.png"],
		},
		undefined,
		undefined,
		ctx,
	);
	toolResultHook?.({ toolName: "deliver_files", isError: false, details: deliverPayload });
	await agentEndHook?.({}, ctx);
	const l2 = await readResearchLedger(dir);
	expect(l2?.findings).toHaveLength(2);
	expect(l2?.findings[1]?.origin).toBe("agent");
	expect(l2?.findings[1]?.facts?.artifact).toBe("missing");
	await fake.hooks.get("session_shutdown")?.[0]?.();
});
