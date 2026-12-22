import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { afterEach, expect, it } from "vitest";
import { getRuntimeState } from "../src/runtime/state.js";
import { openPlanDb, type PlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import {
	assertOperationNotDuplicate,
	completeOperationId,
	executeShiftHandover,
	MAX_SHIFT_BRIEF_SUMMARY_CHARS,
	registerOperationId,
	ShiftHandoverError,
	type ShiftHandoverRequest,
	safeInPlaceSetModel,
} from "../src/swarm/shift-handover.js";
import {
	detectToolCallIdTruncationCollisions,
	ENDPOINT_APIS,
	type EndpointApiKind,
	getFullEndpointMatrix,
	type ModelCapabilityDescriptor,
} from "../src/swarm/shift-handover-matrix.js";
import { computeOperationId } from "../src/swarm/ticket-schema.js";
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

const MODELS: Record<EndpointApiKind, ModelCapabilityDescriptor> = {
	"anthropic-messages": mkModel("anthropic", "anthropic-messages", "claude-opus-4-6", "claude-4"),
	"openai-responses": mkModel("openai", "openai-responses", "gpt-5.4", "gpt-5"),
	"google-interactions": mkModel("google", "google-interactions", "gemini-3-pro", "gemini-3"),
	"openai-compatible-qwen": mkModel("qwen", "openai-compatible-qwen", "qwen3-vl-max", "qwen-3"),
};
const TEXT_ONLY = mkModel("qwen", "openai-compatible-qwen", "qwen3-coder-text-only", "qwen-3", ["text"]);
const CLAUDE_SONNET = mkModel("anthropic", "anthropic-messages", "claude-sonnet-4-6", "claude-4");
const QUIESCENT = { isStreaming: false, pendingToolCalls: 0 } as const;

function createSeededPlan(dataDir: string, backend: PlanDbBackendKind = "sqlite") {
	const db = openPlanDb({ dataDir, backend });
	const scheduler = new ResearchPlanScheduler({ db });
	const snap = scheduler.createPlan({
		planId: "plan-p2",
		swarmId: "swarm-p2",
		title: "PBMC scRNA-seq reproduction",
		rootBudgetLimit: 50000,
		tickets: [
			{ ticketId: "t-compute", kind: "task", title: "Run scanpy pipeline", botId: "compute" },
			{
				ticketId: "t-review-a",
				kind: "blind_review",
				title: "Blind review UMAP clusters",
				deps: ["t-compute"],
				blindVisibility: "isolated",
			},
			{
				ticketId: "t-review-b",
				kind: "blind_review",
				title: "Sibling independent blind review",
				deps: ["t-compute"],
				blindVisibility: "isolated",
			},
		],
	});
	return { db, scheduler, planHash: snap.plan.planHash };
}

const handoverReq = (db: PlanDb, overrides: Partial<ShiftHandoverRequest> = {}): ShiftHandoverRequest => ({
	db,
	planId: "plan-p2",
	ticketId: "t-compute",
	fromModel: MODELS["anthropic-messages"],
	toModel: MODELS["openai-responses"],
	sessionState: QUIESCENT,
	auditedSummary: "Clean audited shift handover.",
	...overrides,
});

function expectShiftError(fn: () => unknown, code: string): void {
	try {
		fn();
		expect.unreachable(`Expected ShiftHandoverError(${code})`);
	} catch (err) {
		expect(err).toBeInstanceOf(ShiftHandoverError);
		expect((err as ShiftHandoverError).code).toBe(code);
	}
}

async function expectShiftErrorAsync(fn: () => Promise<unknown>, code: string): Promise<void> {
	try {
		await fn();
		expect.unreachable(`Expected ShiftHandoverError(${code})`);
	} catch (err) {
		expect(err).toBeInstanceOf(ShiftHandoverError);
		expect((err as ShiftHandoverError).code).toBe(code);
	}
}

it("P2 red: blocks 16 parallel 64-char-colliding OpenAI toolCallIds -> Claude in-place setModel, succeeds via Shift Handover", async () => {
	const prefix64 = "fc_resp_0123456789abcdef0123456789abcdef0123456789abcdef_batch00";
	expect(prefix64.length).toBe(64);
	const parallelIds = Array.from({ length: 16 }, (_, i) => `${prefix64}_call_${String(i).padStart(2, "0")}`);
	const report = detectToolCallIdTruncationCollisions(parallelIds, "anthropic-messages");
	expect(report).toMatchObject({ hasCollision: true, targetMaxLength: 64, truncatedCount: 16 });
	expect(report.collisions[0]?.originalIds).toHaveLength(16);

	const { db } = createSeededPlan(makeTmp("pi-bots-p2-collision-"), "sqlite");
	try {
		const ticket = db.getTicket("plan-p2", "t-compute");
		if (!ticket) throw new Error("missing ticket");
		let setModelCalls = 0;
		await expectShiftErrorAsync(
			() =>
				safeInPlaceSetModel({
					ticket,
					fromModel: MODELS["openai-responses"],
					toModel: MODELS["anthropic-messages"],
					sessionState: { ...QUIESCENT, toolCallIds: parallelIds },
					allowInPlaceDowngrade: true,
					setModel: () => {
						setModelCalls += 1;
						return true;
					},
				}),
			"TOOL_CALL_ID_COLLISION_REQUIRES_SHIFT_HANDOVER",
		);
		expect(setModelCalls).toBe(0);

		const res = executeShiftHandover(
			handoverReq(db, {
				fromModel: MODELS["openai-responses"],
				toModel: MODELS["anthropic-messages"],
				sessionState: { ...QUIESCENT, toolCallIds: parallelIds },
			}),
		);
		expect(res.shiftGeneration).toBe(1);
		expect(res.matrixDecision.recommendedMode).toBe("shift_handover");
		expect(res.brief.toModel.api).toBe("anthropic-messages");
	} finally {
		db.close();
	}
});

it("enforces VISION_CAPABILITY_REQUIRED on UMAP .png blind_review tickets", async () => {
	const { db, scheduler } = createSeededPlan(makeTmp("pi-bots-p2-vision-"), "sqlite");
	try {
		scheduler.claimTicket("plan-p2", "t-compute", "compute", "att-1");
		await scheduler.submitArtifact("plan-p2", "t-compute", [
			{ path: "results/umap_clusters.png", sha256: sha256Hex("umap-png-bytes") },
		]);
		expectShiftError(
			() => executeShiftHandover(handoverReq(db, { ticketId: "t-review-a", toModel: TEXT_ONLY })),
			"VISION_CAPABILITY_REQUIRED",
		);
		const ok = executeShiftHandover(
			handoverReq(db, { ticketId: "t-review-a", toModel: MODELS["openai-compatible-qwen"] }),
		);
		expect(ok.shiftGeneration).toBe(1);
		expect(ok.brief.artifactManifest.some((a) => a.path === "results/umap_clusters.png")).toBe(true);
	} finally {
		db.close();
	}
});

it("P2 red: rejects streaming/pending-tool/in-flight sessions and duplicate cross-shift operationIds", () => {
	const { db, planHash } = createSeededPlan(makeTmp("pi-bots-p2-quiescence-"), "sqlite");
	try {
		expectShiftError(
			() =>
				executeShiftHandover(handoverReq(db, { sessionState: { isStreaming: true, pendingToolCalls: 0 } })),
			"SESSION_NOT_QUIESCENT",
		);
		expectShiftError(
			() =>
				executeShiftHandover(handoverReq(db, { sessionState: { isStreaming: false, pendingToolCalls: 2 } })),
			"SESSION_NOT_QUIESCENT",
		);
		const op = registerOperationId(db, {
			planId: "plan-p2",
			ticketId: "t-compute",
			planHash,
			shiftGeneration: 0,
		});
		expect(op.operationId).toBe(computeOperationId("t-compute", planHash));
		expectShiftError(() => executeShiftHandover(handoverReq(db)), "SESSION_NOT_QUIESCENT");

		completeOperationId(db, "plan-p2", op.operationId);
		const res = executeShiftHandover(handoverReq(db));
		expect(res.brief.doNotRedoOperationIds).toContain(op.operationId);
		expectShiftError(
			() => assertOperationNotDuplicate(db, "plan-p2", "t-compute", planHash),
			"DUPLICATE_OPERATION_ID",
		);
		expectShiftError(
			() =>
				registerOperationId(db, { planId: "plan-p2", ticketId: "t-compute", planHash, shiftGeneration: 1 }),
			"DUPLICATE_OPERATION_ID",
		);
	} finally {
		db.close();
	}
});

it("blocks taint washing, strips thinking/thoughtSignature, caps summary, and isolates unfinished sibling blind reviews", () => {
	const { db } = createSeededPlan(makeTmp("pi-bots-p2-taint-"), "sqlite");
	try {
		const sibling = db.getTicket("plan-p2", "t-review-b");
		const compute = db.getTicket("plan-p2", "t-compute");
		if (!sibling || !compute) throw new Error("missing tickets");
		db.upsertTicket({
			...sibling,
			summary: "SECRET_SIBLING_DRAFT",
			artifactDigests: [{ path: "reviews/sibling-secret-draft.png", sha256: sha256Hex("secret") }],
		});
		db.upsertTicket({ ...compute, tainted: true, taintSources: ["pdf:paper-1.pdf"] });

		expectShiftError(
			() => executeShiftHandover(handoverReq(db, { sessionTaint: { requestedTainted: false } })),
			"TAINT_WASHING_FORBIDDEN",
		);
		const raw = `<thinking>secret chain</thinking> "thoughtSignature":"sig_abc" ${"A".repeat(2000)}`;
		const res = executeShiftHandover(
			handoverReq(db, {
				fromModel: MODELS["google-interactions"],
				toModel: MODELS["anthropic-messages"],
				auditedSummary: raw,
				sessionTaint: { tainted: true, taintSources: ["web:untrusted"] },
			}),
		);
		expect(res.brief.tainted).toBe(true);
		expect(res.brief.taintSources).toEqual(["pdf:paper-1.pdf", "web:untrusted"]);
		expect(res.brief.summary.length).toBeLessThanOrEqual(MAX_SHIFT_BRIEF_SUMMARY_CHARS);
		expect(res.brief.summary).not.toContain("secret chain");
		expect(res.brief.summary).not.toContain("thoughtSignature");
		expect(res.brief.isolatedSiblingTicketsRedacted).toBe(2);
		expect(res.brief.artifactManifest.some((a) => a.path.includes("sibling-secret"))).toBe(false);
	} finally {
		db.close();
	}
});

it("P2 red: guards safeInPlaceSetModel against persist:true, false return, and uncertified cross-vendor switches", async () => {
	const { db } = createSeededPlan(makeTmp("pi-bots-p2-inplace-"), "sqlite");
	try {
		const ticket = db.getTicket("plan-p2", "t-compute");
		if (!ticket) throw new Error("missing ticket");
		const base = {
			ticket,
			fromModel: MODELS["anthropic-messages"],
			toModel: CLAUDE_SONNET,
			sessionState: QUIESCENT,
		};
		await expectShiftErrorAsync(
			() => safeInPlaceSetModel({ ...base, persist: true, setModel: () => true }),
			"SET_MODEL_PERSIST_FORBIDDEN",
		);
		await expectShiftErrorAsync(
			() => safeInPlaceSetModel({ ...base, setModel: () => false }),
			"SET_MODEL_REJECTED",
		);
		await expectShiftErrorAsync(
			() => safeInPlaceSetModel({ ...base, toModel: MODELS["openai-responses"], setModel: () => true }),
			"IN_PLACE_SET_MODEL_NOT_CERTIFIED",
		);
		let observedPersist: boolean | undefined;
		const ok = await safeInPlaceSetModel({
			...base,
			setModel: (_m, opts) => {
				observedPersist = opts.persist;
				return true;
			},
		});
		expect(ok).toMatchObject({ switched: true, persist: false });
		expect(observedPersist).toBe(false);
	} finally {
		db.close();
	}
});

it("enforces root-only untainted authority on research_plan shift_handover tool action", async () => {
	const { db } = createSeededPlan(makeTmp("pi-bots-p2-tool-auth-"), "sqlite");
	const fakePi = {
		events: { emit: () => undefined, on: () => () => undefined },
	} as unknown as ExtensionAPI;
	const tool = makeResearchPlanTool(fakePi, { db });
	const params = {
		action: "shift_handover",
		planId: "plan-p2",
		ticketId: "t-compute",
		fromModel: MODELS["anthropic-messages"],
		toModel: MODELS["openai-responses"],
		sessionState: QUIESCENT,
		auditedSummary: "Coordinator handover",
	};
	try {
		getRuntimeState().runContexts.set("sess-tainted", {
			runId: "r1",
			botId: "compute",
			bot: { capabilities: { exec: true, egress: true } },
			tainted: true,
			taintSources: ["pdf:bad.pdf"],
		} as never);
		const taintedCtx = {
			sessionManager: { getSessionId: () => "sess-tainted" },
		} as unknown as ExtensionContext;
		await expect(tool.execute("tc-1", params, undefined, undefined, taintedCtx)).rejects.toThrow(
			/tainted session cannot execute "shift_handover"/,
		);
		const ok = await tool.execute("tc-2", params, undefined, undefined, undefined);
		expect((ok.details as { shiftGeneration: number }).shiftGeneration).toBe(1);
	} finally {
		db.close();
	}
});

it("P2 green: passes all 4x4=16 cross-vendor shift handovers on both sqlite and jsonl with close/reopen persistence", () => {
	const matrix = getFullEndpointMatrix();
	expect(matrix).toHaveLength(16);
	expect(matrix.every((entry) => entry.shiftHandoverSupported)).toBe(true);

	for (const backend of ["sqlite", "jsonl"] as const) {
		const dataDir = makeTmp(`pi-bots-p2-matrix-${backend}-`);
		const { db, planHash } = createSeededPlan(dataDir, backend);
		const op = registerOperationId(db, { planId: "plan-p2", ticketId: "t-compute", planHash });
		completeOperationId(db, "plan-p2", op.operationId);
		db.close();

		let expectedGen = 0;
		for (const fromApi of ENDPOINT_APIS) {
			for (const toApi of ENDPOINT_APIS) {
				const reopened = openPlanDb({ dataDir, backend });
				try {
					expectedGen += 1;
					const res = executeShiftHandover(
						handoverReq(reopened, {
							fromModel: MODELS[fromApi],
							toModel: MODELS[toApi],
							auditedSummary: `Handover #${expectedGen}: ${fromApi} -> ${toApi}`,
						}),
					);
					expect(res.shiftGeneration).toBe(expectedGen);
					expect(res.brief.doNotRedoOperationIds).toContain(op.operationId);
					expectShiftError(
						() => assertOperationNotDuplicate(reopened, "plan-p2", "t-compute", planHash),
						"DUPLICATE_OPERATION_ID",
					);
				} finally {
					reopened.close();
				}
			}
		}
		const finalDb = openPlanDb({ dataDir, backend });
		try {
			expect(finalDb.getTicket("plan-p2", "t-compute")?.shiftGeneration).toBe(16);
			expect(finalDb.getOperation("plan-p2", op.operationId)?.status).toBe("completed");
		} finally {
			finalDb.close();
		}
	}
});
