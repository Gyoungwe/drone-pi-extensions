import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import inquiryExtension from "../src/index.js";
import {
	BOT_HANDOFF_RECORDED_TOPIC,
	FILES_DELIVERED_TOPIC,
	RESEARCH_LEDGER_UPDATED_TOPIC,
} from "../src/research-ledger-schema.js";
import {
	clearResearchLedgerCache,
	readResearchLedger,
	resolveResearchLedgerPath,
} from "../src/research-ledger-store.js";

function createFakePi() {
	const tools = new Map<string, ToolDefinition>();
	const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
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
				const list = listeners.get(topic) ?? [];
				list.push(fn);
				listeners.set(topic, list);
				return () => {
					const cur = listeners.get(topic);
					if (!cur) return;
					const idx = cur.indexOf(fn);
					if (idx >= 0) cur.splice(idx, 1);
				};
			},
			emit(topic: string, payload: unknown) {
				emitted.push({ topic, payload });
				for (const fn of [...(listeners.get(topic) ?? [])]) fn(payload);
			},
		},
	} as unknown as ExtensionAPI;

	return { pi, tools, hooks, emitted };
}

function fakeCtx(cwd: string, trusted = true): ExtensionToolContext {
	return {
		cwd,
		isProjectTrusted: () => trusted,
		sessionManager: { getSessionId: () => "sess-auto-1" },
	} as unknown as ExtensionToolContext;
}

const testEnv = { workspaceDir: "" };

beforeEach(() => {
	clearResearchLedgerCache();
	testEnv.workspaceDir = mkdtempSync(join(tmpdir(), "pi-inquiry-auto-"));
});

afterEach(() => {
	clearResearchLedgerCache();
	rmSync(testEnv.workspaceDir, { recursive: true, force: true });
});

it("T1: auto-captures deliver_files + bash scientific run into 1 draft finding and emits updated event", async () => {
	const dir = testEnv.workspaceDir;
	mkdirSync(join(dir, "scripts"), { recursive: true });
	mkdirSync(join(dir, "results"), { recursive: true });
	writeFileSync(join(dir, "scripts/deseq2.R"), "print('done')\n");
	writeFileSync(join(dir, "results/deg.csv"), "gene,log2FC,padj\nTP53,2.4,0.0012\n");
	writeFileSync(join(dir, "results/volcano.png"), "PNG_BINARY_BYTES");

	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, ctx);

	const toolResultHook = fake.hooks.get("tool_result")?.[0];
	const agentEndHook = fake.hooks.get("agent_end")?.[0];

	toolResultHook?.({
		toolName: "bash",
		isError: false,
		input: { command: "Rscript scripts/deseq2.R" },
		content: [{ type: "text", text: "Completed DESeq2: p-val=0.0012, log2FC=2.4, FDR=0.015" }],
	});
	toolResultHook?.({
		toolName: "deliver_files",
		isError: false,
		details: {
			files: [
				{ path: "results/deg.csv", kind: "table" },
				{ path: "results/volcano.png", kind: "figure" },
			],
		},
	});
	await agentEndHook?.({}, ctx);

	const ledger = await readResearchLedger(dir);
	expect(ledger).not.toBeNull();
	expect(ledger?.findings).toHaveLength(1);
	const f1 = ledger?.findings[0];
	expect(f1?.id).toBe("F001");
	expect(f1?.origin).toBe("auto_capture");
	expect(f1?.verdictClass).toBe("exploratory");
	expect(f1?.facts).toEqual({
		execution: "passed",
		artifact: "verified",
		domainCheck: "untested",
		explanation: "deferred",
	});
	expect(f1?.trackedFiles?.map((t) => t.path).sort()).toEqual([
		"results/deg.csv",
		"results/volcano.png",
		"scripts/deseq2.R",
	]);
	expect(fake.emitted.some((e) => e.topic === RESEARCH_LEDGER_UPDATED_TOPIC)).toBe(true);
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("T1 yield: does not duplicate finding when model explicitly calls research_ledger(record_finding) in same turn", async () => {
	const dir = testEnv.workspaceDir;
	mkdirSync(join(dir, "scripts"), { recursive: true });
	mkdirSync(join(dir, "results"), { recursive: true });
	writeFileSync(join(dir, "scripts/run.py"), "print('ok')\n");
	writeFileSync(join(dir, "results/plot.png"), "IMG_DATA");

	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, ctx);

	const toolResultHook = fake.hooks.get("tool_result")?.[0];
	const agentEndHook = fake.hooks.get("agent_end")?.[0];
	const ledgerTool = fake.tools.get("research_ledger");

	toolResultHook?.({
		toolName: "bash",
		isError: false,
		input: { command: "python3 scripts/run.py" },
		content: [{ type: "text", text: "AUC=0.89, p-value=0.003" }],
	});
	await ledgerTool?.execute(
		"rf-1",
		{
			action: "record_finding",
			claim: "Model explicitly recorded AUC=0.89",
			verdictClass: "exploratory",
			scriptPaths: ["scripts/run.py"],
		},
		undefined,
		undefined,
		ctx,
	);
	fake.pi.events.emit(FILES_DELIVERED_TOPIC, {
		files: [{ path: "results/plot.png", kind: "figure" }],
	});
	await agentEndHook?.({}, ctx);

	const ledger = await readResearchLedger(dir);
	expect(ledger?.findings).toHaveLength(1);
	expect(ledger?.findings[0]?.origin).toBe("agent");
	expect(ledger?.findings[0]?.facts?.execution).toBe("passed");
	expect(ledger?.findings[0]?.facts?.artifact).toBe("verified");
	expect(ledger?.findings[0]?.trackedFiles?.map((t) => t.path).sort()).toEqual([
		"results/plot.png",
		"scripts/run.py",
	]);
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("T1 B3: captures bot handoff scientificVerdict & nullComparison via host bus", async () => {
	const dir = testEnv.workspaceDir;
	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const ctx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, ctx);

	fake.pi.events.emit(BOT_HANDOFF_RECORDED_TOPIC, {
		from: "analysis",
		outcome: "succeeded",
		verdict: "pass",
		scientificVerdict: "signal_detected",
		summary: "Subagent verified permutation signal",
		nullComparison: {
			passed: true,
			permutations: 50,
			empiricalP: 0.02,
			independentUnit: "n=10 donors",
			method: "shuffle",
		},
	});
	await fake.hooks.get("agent_end")?.[0]?.({}, ctx);

	const ledger = await readResearchLedger(dir);
	expect(ledger?.currentVerdict).toBe("signal_detected");
	expect(ledger?.nullChecks).toHaveLength(1);
	expect(ledger?.findings).toHaveLength(1);
	expect(ledger?.findings[0]?.facts?.domainCheck).toBe("signal");
	await fake.hooks.get("session_shutdown")?.[0]?.();
});

it("T2: zero trigger on pure chat, plain bash, untrusted workspace, or OS temp root", async () => {
	const dir = testEnv.workspaceDir;
	mkdirSync(join(dir, "results"), { recursive: true });
	writeFileSync(join(dir, "results/fig.png"), "IMG");

	const fake = createFakePi();
	await inquiryExtension(fake.pi, { stateDirectory: join(dir, "state") });
	const trustedCtx = fakeCtx(dir, true);
	fake.hooks.get("session_start")?.[0]?.({}, trustedCtx);

	const toolResultHook = fake.hooks.get("tool_result")?.[0];
	const agentEndHook = fake.hooks.get("agent_end")?.[0];

	// Pure chat turn (no tools)
	await agentEndHook?.({}, trustedCtx);
	expect(existsSync(resolveResearchLedgerPath(dir))).toBe(false);

	// Non-scientific bash command
	toolResultHook?.({
		toolName: "bash",
		isError: false,
		input: { command: "ls -la" },
		content: [{ type: "text", text: "README.md\npackage.json\n" }],
	});
	await agentEndHook?.({}, trustedCtx);
	expect(existsSync(resolveResearchLedgerPath(dir))).toBe(false);

	// Untrusted workspace with scientific output -> must NOT write and must NOT throw
	const untrustedCtx = fakeCtx(dir, false);
	toolResultHook?.({
		toolName: "deliver_files",
		isError: false,
		details: { files: [{ path: "results/fig.png", kind: "figure" }] },
	});
	await expect(agentEndHook?.({}, untrustedCtx)).resolves.toBeUndefined();
	expect(existsSync(resolveResearchLedgerPath(dir))).toBe(false);

	// OS temp root -> must NOT write and must NOT throw
	const tmpCtx = fakeCtx(tmpdir(), true);
	toolResultHook?.({
		toolName: "deliver_files",
		isError: false,
		details: { files: [{ path: "results/fig.png", kind: "figure" }] },
	});
	await expect(agentEndHook?.({}, tmpCtx)).resolves.toBeUndefined();
	await fake.hooks.get("session_shutdown")?.[0]?.();
});
