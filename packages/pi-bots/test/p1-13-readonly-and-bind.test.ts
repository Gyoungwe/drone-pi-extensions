import { afterEach, expect, it, vi } from "vitest";
import { isWriteToolName, parseBotMarkdown } from "../src/definition.js";
import piBotsReadOnly from "../src/index.readonly.js";
import { bindNativeChildExtensions } from "../src/runtime/child-session.js";
import { isReviewWriteBlocked } from "../src/runtime/guards.js";
import { getRuntimeState, resetRuntimeStateForTests } from "../src/runtime/state.js";
import { handoffReportParameters } from "../src/tools/handoff-schema.js";
import type { RunContext } from "../src/types.js";

afterEach(() => {
	resetRuntimeStateForTests();
});

it("classifies omics_fetch, discovery_* write tools, evidence_freeze_plan, and experiment_ledger_record as write tools", () => {
	const writeTools = [
		"omics_fetch",
		"evidence_freeze_plan",
		"experiment_ledger_record",
		"discovery_bind_workspace",
		"discovery_create_plan",
		"discovery_record_inquiry",
		"discovery_create_kernel",
		"discovery_execute_kernel",
		"discovery_export_script",
		"discovery_close_kernel",
		"discovery_cancel_execution",
		"discovery_future_write_tool",
		"subagent_control",
		"direct_job",
		"todo",
		"knowledge_cloud_sync",
		"knowledge_topic",
		"knowledge_explainer",
		"knowledge_wiki",
		"knowledge_maintain",
		"knowledge_delegate",
		"knowledge_manage_categories",
	];
	for (const tool of writeTools) {
		expect(isWriteToolName(tool)).toBe(true);
		expect(isReviewWriteBlocked(tool)).toContain("Blocked: review bot cannot invoke write/exec tool");
	}

	// Read-only discovery tools stay allowed
	expect(isWriteToolName("discovery_status")).toBe(false);
	expect(isWriteToolName("discovery_list_records")).toBe(false);
	expect(isWriteToolName("discovery_search_records")).toBe(false);
	expect(isReviewWriteBlocked("discovery_status")).toBeUndefined();
});

it("strips newly registered write tools from review bot definitions during parseBotMarkdown", () => {
	const md = [
		"---",
		"id: review",
		"name: Review",
		"tools: read, grep, discovery_status, omics_fetch, direct_job, todo, subagent_control, knowledge_wiki, knowledge_cloud_sync, discovery_execute_kernel, evidence_freeze_plan, experiment_ledger_record",
		"---",
		"Review body",
	].join("\n");
	const parsed = parseBotMarkdown(md, { sourcePath: "/agents/review.md", sourceKind: "bundled" });
	expect(parsed.tools).toEqual(["read", "grep", "discovery_status"]);
});

it("rekeys RunContext BEFORE calling session.bindExtensions (even without UI) so session_start registers child tools", async () => {
	const state = getRuntimeState();
	const bot = parseBotMarkdown("---\nid: analysis\nname: Analysis\ntools: read\n---\nPrompt", {
		sourcePath: "/agents/analysis.md",
		sourceKind: "bundled",
	});
	const runCtx: RunContext = {
		runId: "run-1",
		rootRunId: "run-1",
		botId: "analysis",
		bot,
		sessionId: "synthetic-child-id",
		parentSessionId: "parent-1",
		cwd: "/tmp",
		depth: 1,
		effectivePermission: "ask",
		budget: { maxDepth: 2, maxRuns: 10, maxConcurrent: 4, maxPairRounds: 4, maxTotalTokens: 100000 },
	};
	state.runContexts.set(runCtx.sessionId, runCtx);

	const registeredTools: string[] = [];
	let sessionStartHandler: ((event: unknown, ctx: unknown) => void) | undefined;
	const fakePi = {
		events: { emit: vi.fn(), on: vi.fn(() => () => undefined) },
		registerTool: (tool: { name: string }) => registeredTools.push(tool.name),
		getAllTools: () => registeredTools.map((name) => ({ name })),
		on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
			if (event === "session_start") sessionStartHandler = handler;
		},
	};
	piBotsReadOnly(fakePi as never);

	const actualSessionId = "native-session-real-id";
	let seenRunCtxDuringBind: RunContext | undefined;
	const fakeSession = {
		sessionId: actualSessionId,
		bindExtensions: vi.fn(async () => {
			seenRunCtxDuringBind = getRuntimeState().runContexts.get(actualSessionId);
			sessionStartHandler?.({}, { sessionManager: { getSessionId: () => actualSessionId } });
		}),
	};

	// Headless (parentUi === undefined) must still call bindExtensions after rekeying
	await bindNativeChildExtensions(fakeSession, runCtx, undefined);

	expect(fakeSession.bindExtensions).toHaveBeenCalledTimes(1);
	expect(seenRunCtxDuringBind?.botId).toBe("analysis");
	expect(seenRunCtxDuringBind?.sessionId).toBe(actualSessionId);
	expect(getRuntimeState().runContexts.has("synthetic-child-id")).toBe(false);
	expect(registeredTools).toContain("bot_report");
	expect(registeredTools).toContain("bot_reply");
	expect(registeredTools).toContain("subagent");
	expect(registeredTools).not.toContain("contact_supervisor");
	expect(registeredTools).not.toContain("handoff_report");
	expect(registeredTools).not.toContain("subagent_send");
	expect(registeredTools).not.toContain("subagent_stop");
	expect(registeredTools).not.toContain("bot_report_done");
	expect(registeredTools).not.toContain("bot_ask_parent");
});

it("exports explicit TypeBox properties for handoff_report evidence, findings, candidates, and steps", () => {
	expect(handoffReportParameters).toMatchObject({ type: "object", additionalProperties: true });

	const { evidence, findings, candidates, steps } = handoffReportParameters.properties;
	expect(evidence.items).toMatchObject({ type: "object" });
	expect(Object.keys(evidence.items.properties)).toEqual(
		expect.arrayContaining(["path", "lineStart", "lineEnd", "quote", "note"]),
	);

	expect(Object.keys(findings.items.properties)).toEqual(expect.arrayContaining(["message", "evidence"]));

	expect(Object.keys(candidates.items.properties)).toEqual(
		expect.arrayContaining(["id", "kind", "title", "summary", "payload", "evidence"]),
	);

	expect(Object.keys(steps.items.properties)).toEqual(expect.arrayContaining(["n", "status", "note"]));
	// Backward compatibility: findings.evidence is optional without minItems so droppedWithoutEvidence callers still pass schema
	expect(findings.items.required).toEqual(["message"]);
	expect(findings.items.properties.evidence.minItems).toBeUndefined();
});

it("cleans up rekeyed RuntimeState and disposes session when bindExtensions throws, and trims whitespace/case on write tools", async () => {
	expect(isWriteToolName(" OMICS_FETCH ")).toBe(true);
	expect(isWriteToolName(" Discovery_Execute_Kernel ")).toBe(true);
	expect(isWriteToolName("provenance_graph_record")).toBe(true);
	expect(isWriteToolName("inquiry_record")).toBe(true);
	expect(isReviewWriteBlocked(" OMICS_FETCH ")).toContain(
		"Blocked: review bot cannot invoke write/exec tool",
	);

	const state = getRuntimeState();
	const bot = parseBotMarkdown("---\nid: analysis\nname: Analysis\ntools: read\n---\nPrompt", {
		sourcePath: "/agents/analysis.md",
		sourceKind: "bundled",
	});
	const runCtx: RunContext = {
		runId: "run-err",
		rootRunId: "run-err",
		botId: "analysis",
		bot,
		sessionId: "synthetic-err-id",
		parentSessionId: "parent-err",
		cwd: "/tmp",
		depth: 1,
		effectivePermission: "ask",
		budget: { maxDepth: 2, maxRuns: 10, maxConcurrent: 4, maxPairRounds: 4, maxTotalTokens: 100000 },
	};
	state.runContexts.set(runCtx.sessionId, runCtx);
	state.parentBridges.set(runCtx.sessionId, {
		parentSessionId: "parent-err",
		hasUI: false,
		sendSteer: vi.fn(),
	});

	const dispose = vi.fn();
	const failingSession = {
		sessionId: "native-err-real-id",
		bindExtensions: vi.fn(async () => {
			throw new Error("bind boom");
		}),
		dispose,
	};

	await expect(bindNativeChildExtensions(failingSession, runCtx, undefined)).rejects.toThrow(/bind boom/);
	expect(dispose).toHaveBeenCalledTimes(1);
	expect(state.runContexts.has("synthetic-err-id")).toBe(false);
	expect(state.runContexts.has("native-err-real-id")).toBe(false);
	expect(state.parentBridges.has("synthetic-err-id")).toBe(false);
	expect(state.parentBridges.has("native-err-real-id")).toBe(false);
});
