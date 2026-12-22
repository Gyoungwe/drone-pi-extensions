import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { Check } from "@gyoungwe/node-runtime/schema";
import { afterEach, expect, it } from "vitest";
import { getRuntimeState } from "../src/runtime/state.js";
import { openPlanDb } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import {
	assertQuiescentSession,
	assertVisionCapabilityForTicket,
	executeShiftHandover,
	ShiftHandoverError,
} from "../src/swarm/shift-handover.js";
import type { EndpointApiKind, ModelCapabilityDescriptor } from "../src/swarm/shift-handover-matrix.js";
import { ResearchTicketSchema } from "../src/swarm/ticket-schema.js";
import { makeResearchPlanTool } from "../src/swarm/tools.js";

const tmpDirs: string[] = [];
const makeTmp = (prefix: string): string => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
};

afterEach(() => {
	const state = getRuntimeState();
	state.runContexts.clear();
	state.sessionIdentities.clear();
	while (tmpDirs.length) {
		const dir = tmpDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const mkModel = (
	provider: string,
	api: EndpointApiKind,
	id: string,
	family: string,
	input: readonly string[] = ["text", "image"],
): ModelCapabilityDescriptor => ({ provider, api, id, family, input });

const CLAUDE_OPUS = mkModel("anthropic", "anthropic-messages", "claude-opus-4-6", "claude-4");
const OPENAI_GPT = mkModel("openai", "openai-responses", "gpt-5.4", "gpt-5");
const GEMINI_PRO = mkModel("google", "google-interactions", "gemini-3-pro", "gemini-3");
const QWEN_TEXT = mkModel("qwen", "openai-compatible-qwen", "qwen3-coder", "qwen-3", ["text"]);
const QUIESCENT = { isStreaming: false, pendingToolCalls: 0 } as const;
const FAKE_PI = {
	events: { emit: () => undefined, on: () => () => undefined },
} as unknown as ExtensionAPI;

const ctxFor = (sessionId: string): ExtensionContext =>
	({ sessionManager: { getSessionId: () => sessionId } }) as unknown as ExtensionContext;

function expectShiftCode(fn: () => unknown, code: string): void {
	try {
		fn();
		expect.unreachable(`Expected ShiftHandoverError(${code})`);
	} catch (err) {
		expect(err).toBeInstanceOf(ShiftHandoverError);
		expect((err as ShiftHandoverError).code).toBe(code);
	}
}

async function expectShiftCodeAsync(fn: () => Promise<unknown>, code: string): Promise<void> {
	try {
		await fn();
		expect.unreachable(`Expected ShiftHandoverError(${code})`);
	} catch (err) {
		expect(err).toBeInstanceOf(ShiftHandoverError);
		expect((err as ShiftHandoverError).code).toBe(code);
	}
}

function seedAuthPlan(prefix: string) {
	const db = openPlanDb({ dataDir: makeTmp(prefix), backend: "sqlite" });
	new ResearchPlanScheduler({ db }).createPlan({
		planId: "plan-auth",
		swarmId: "swarm-auth",
		title: "Auth verification plan",
		rootBudgetLimit: 10000,
		tickets: [
			{
				ticketId: "t-tainted",
				kind: "task",
				title: "Literature read",
				tainted: true,
				taintSources: ["pdf:paper.pdf"],
			},
		],
	});
	const tool = makeResearchPlanTool(FAKE_PI, { db });
	const base = {
		action: "shift_handover",
		planId: "plan-auth",
		ticketId: "t-tainted",
		fromModel: CLAUDE_OPUS,
		toModel: OPENAI_GPT,
		sessionState: QUIESCENT,
		auditedSummary: "Shift attempt",
	};
	return { db, tool, base };
}

it("blocks untainted child, tainted child, and read-only bot on research_plan shift_handover", async () => {
	const { db, tool, base } = seedAuthPlan("pi-bots-p2-sec-auth-");
	try {
		const state = getRuntimeState();
		const writableChildBot = { capabilities: { exec: true, egress: true } };
		state.runContexts.set("sess-child-clean", {
			runId: "r-clean",
			botId: "compute",
			bot: writableChildBot,
			tainted: false,
		} as never);
		state.sessionIdentities.set("sess-child-ident", {
			botId: "compute",
			bot: writableChildBot,
			isChild: true,
		} as never);
		state.runContexts.set("sess-child-taint-src", {
			runId: "r-tsrc",
			botId: "compute",
			bot: writableChildBot,
			tainted: false,
			taintSources: ["pdf:injected.pdf"],
		} as never);
		state.sessionIdentities.set("sess-ro-review", { botId: "review", isChild: false } as never);
		state.sessionIdentities.set("sess-ro-custom", {
			botId: "auditor",
			isChild: false,
			bot: { id: "auditor", capabilities: { exec: false, egress: true } },
		} as never);

		await expect(tool.execute("c1", base, undefined, undefined, ctxFor("sess-child-clean"))).rejects.toThrow(
			/child\/subagent session cannot execute "shift_handover"/,
		);
		await expect(tool.execute("c2", base, undefined, undefined, ctxFor("sess-child-ident"))).rejects.toThrow(
			/child\/subagent session cannot execute "shift_handover"/,
		);
		await expect(
			tool.execute("c3", base, undefined, undefined, ctxFor("sess-child-taint-src")),
		).rejects.toThrow(/tainted session cannot execute "shift_handover"/);
		await expect(tool.execute("c4", base, undefined, undefined, ctxFor("sess-ro-review"))).rejects.toThrow(
			/read-only bot "review" cannot mutate research_plan \(shift_handover\)/,
		);
		await expect(tool.execute("c5", base, undefined, undefined, ctxFor("sess-ro-custom"))).rejects.toThrow(
			/read-only bot "auditor" cannot mutate research_plan \(shift_handover\)/,
		);
	} finally {
		db.close();
	}
});

it("fails closed on taint washing and omitted/malformed quiescence state", async () => {
	const { db, tool, base } = seedAuthPlan("pi-bots-p2-sec-quiesce-");
	try {
		await expectShiftCodeAsync(
			() => tool.execute("c6", { ...base, requestedTainted: false }, undefined, undefined, undefined),
			"TAINT_WASHING_FORBIDDEN",
		);
		for (const badState of [
			undefined,
			{},
			{ isStreaming: false, pendingToolCalls: 0, inFlightOperationIds: "op-1" },
		]) {
			await expectShiftCodeAsync(
				() => tool.execute("c-bad", { ...base, sessionState: badState }, undefined, undefined, undefined),
				"SESSION_NOT_QUIESCENT",
			);
		}
		expectShiftCode(() => assertQuiescentSession(undefined as never), "SESSION_NOT_QUIESCENT");
		expectShiftCode(
			() => assertQuiescentSession({ isStreaming: false, pendingToolCalls: -1 }),
			"SESSION_NOT_QUIESCENT",
		);
		expectShiftCode(
			() =>
				assertQuiescentSession({ isStreaming: false, pendingToolCalls: 0, inFlightOperationIds: ["op-a"] }),
			"SESSION_NOT_QUIESCENT",
		);
	} finally {
		db.close();
	}
});

it("strips thinking/thoughtSignature variants, redacts all isolated siblings, inherits dep taint, and validates long ticketIds", () => {
	const db = openPlanDb({ dataDir: makeTmp("pi-bots-p2-sec-brief-"), backend: "sqlite" });
	const longTicketId = `t-${"x".repeat(118)}`;
	new ResearchPlanScheduler({ db }).createPlan({
		planId: "plan-brief",
		swarmId: "swarm-brief",
		title: "Brief isolation plan",
		rootBudgetLimit: 10000,
		tickets: [
			{ ticketId: "t-lit", kind: "task", title: "Read paper", tainted: true, taintSources: ["pdf:raw.pdf"] },
			{ ticketId: longTicketId, kind: "task", title: "Downstream task", deps: ["t-lit"] },
			{ ticketId: "t-iso-param", kind: "param_card", title: "Isolated card", blindVisibility: "isolated" },
			{ ticketId: "t-iso-task", kind: "task", title: "Isolated task", blindVisibility: "isolated" },
			{
				ticketId: "t-iso-review",
				kind: "blind_review",
				title: "Isolated review",
				blindVisibility: "isolated",
			},
		],
	});
	try {
		const isoTask = db.getTicket("plan-brief", "t-iso-task");
		const isoParam = db.getTicket("plan-brief", "t-iso-param");
		if (!isoTask || !isoParam) throw new Error("missing isolated siblings");
		db.upsertTicket({
			...isoTask,
			summary: "SECRET_TASK_DRAFT",
			artifactDigests: [{ path: "drafts/secret-task.tsv", sha256: sha256Hex("secret-task") }],
		});
		db.upsertTicket({ ...isoParam, status: "parked", summary: "SECRET_PARAM_CARD" });

		const raw = [
			"Keep this clean fact.",
			'<thinking attr="1">hidden chain</thinking>',
			"<redacted_thinking>redacted payload</redacted_thinking>",
			"<antThinking>ant payload</antThinking>",
			'{"thinking": "json secret", "thoughtSignature": "sig_with_\\"escaped\\"_quote"}',
			"thought_signature='snake_sig_123' thoughtSignature=raw_sig_456",
			"<thinking>unclosed trailing reasoning",
		].join(" ");
		const res = executeShiftHandover({
			db,
			planId: "plan-brief",
			ticketId: longTicketId,
			fromModel: GEMINI_PRO,
			toModel: CLAUDE_OPUS,
			sessionState: QUIESCENT,
			auditedSummary: raw,
		});
		expect(res.brief.summary).toContain("Keep this clean fact.");
		for (const forbidden of [
			"hidden chain",
			"redacted payload",
			"ant payload",
			"json secret",
			"thoughtSignature",
			"thought_signature",
			"snake_sig_123",
			"raw_sig_456",
			"unclosed trailing reasoning",
		]) {
			expect(res.brief.summary).not.toContain(forbidden);
		}
		expect(res.brief.tainted).toBe(true);
		expect(res.brief.taintSources).toEqual(["pdf:raw.pdf"]);
		expect(res.brief.isolatedSiblingTicketsRedacted).toBe(3);
		expect(res.brief.artifactManifest.some((a) => a.path.includes("secret-task"))).toBe(false);
		expect(res.brief.briefId.length).toBeLessThanOrEqual(128);
		expect(Check(ResearchTicketSchema, res.ticket)).toBe(true);
	} finally {
		db.close();
	}
});

it("enforces VISION_CAPABILITY_REQUIRED across image extensions, uppercase .PNG, QC/UMAP plots, requiresVision, and missing/empty input", async () => {
	const emptyInputModel: ModelCapabilityDescriptor = { ...QWEN_TEXT, input: [] };
	const missingInputModel = { ...QWEN_TEXT, input: undefined } as unknown as ModelCapabilityDescriptor;
	const baseTicket = {
		ticketId: "t-br",
		kind: "blind_review" as const,
		title: "Independent review",
		artifactDigests: [],
	};
	for (const ext of [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".PNG"]) {
		const dep = [{ path: `results/plot${ext}`, sha256: sha256Hex(ext) }];
		for (const target of [QWEN_TEXT, emptyInputModel, missingInputModel]) {
			expectShiftCode(
				() => assertVisionCapabilityForTicket(baseTicket, target, dep),
				"VISION_CAPABILITY_REQUIRED",
			);
		}
		expect(() => assertVisionCapabilityForTicket(baseTicket, CLAUDE_OPUS, dep)).not.toThrow();
	}
	for (const title of ["Review UMAP projection", "盲审 QC 图", "复核UMAP图", "QC_fig verification"]) {
		expectShiftCode(
			() => assertVisionCapabilityForTicket({ ...baseTicket, title }, QWEN_TEXT),
			"VISION_CAPABILITY_REQUIRED",
		);
	}
	expectShiftCode(
		() =>
			assertVisionCapabilityForTicket(
				{
					ticketId: "t-vis-task",
					kind: "task",
					title: "Inspect image",
					requiresVision: true,
					artifactDigests: [],
				},
				emptyInputModel,
			),
		"VISION_CAPABILITY_REQUIRED",
	);

	const db = openPlanDb({ dataDir: makeTmp("pi-bots-p2-sec-vis-"), backend: "sqlite" });
	new ResearchPlanScheduler({ db }).createPlan({
		planId: "plan-vis",
		swarmId: "swarm-vis",
		title: "Vision tool check",
		rootBudgetLimit: 5000,
		tickets: [{ ticketId: "t-vis", kind: "task", title: "Plot QC", requiresVision: true }],
	});
	try {
		const tool = makeResearchPlanTool(FAKE_PI, { db });
		await expectShiftCodeAsync(
			() =>
				tool.execute(
					"v1",
					{
						action: "shift_handover",
						planId: "plan-vis",
						ticketId: "t-vis",
						fromModel: CLAUDE_OPUS,
						toModel: { provider: "qwen", api: "openai-compatible-qwen", id: "qwen3-no-input" },
						sessionState: QUIESCENT,
						auditedSummary: "Vision check",
					},
					undefined,
					undefined,
					undefined,
				),
			"VISION_CAPABILITY_REQUIRED",
		);
	} finally {
		db.close();
	}
});
