import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openPlanDb, type PlanDbBackendKind } from "../src/swarm/plan-db.js";
import { ResearchPlanScheduler } from "../src/swarm/scheduler.js";
import {
	assertOperationNotDuplicate,
	completeOperationId,
	executeShiftHandover,
	registerOperationId,
	ShiftHandoverError,
	safeInPlaceSetModel,
} from "../src/swarm/shift-handover.js";
import {
	detectToolCallIdTruncationCollisions,
	type EndpointApiKind,
	evaluateModelSwitchMatrix,
	type ModelCapabilityDescriptor,
} from "../src/swarm/shift-handover-matrix.js";
import { computeOperationId } from "../src/swarm/ticket-schema.js";

const tmpDirs: string[] = [];
const makeTmp = (prefix: string): string => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
};

afterEach(() => {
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
const CLAUDE_SONNET = mkModel("anthropic", "anthropic-messages", "claude-sonnet-4-6", "claude-4");
const CLAUDE_35 = mkModel("anthropic", "anthropic-messages", "claude-3-5-sonnet", "claude-3");
const OPENAI_GPT = mkModel("openai", "openai-responses", "gpt-5.4", "gpt-5");
const QUIESCENT = { isStreaming: false, pendingToolCalls: 0 } as const;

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

function seedOpPlan(dataDir: string, backend: PlanDbBackendKind) {
	const db = openPlanDb({ dataDir, backend });
	const snap = new ResearchPlanScheduler({ db }).createPlan({
		planId: "plan-op",
		swarmId: "swarm-op",
		title: "Idempotency persistence",
		rootBudgetLimit: 10000,
		tickets: [
			{ ticketId: "t-job", kind: "task", title: "Run HPC job" },
			{ ticketId: "t-rollback", kind: "task", title: "Rollback job" },
		],
	});
	return { db, planHash: snap.plan.planHash };
}

it("rolls back failed operation transactions cleanly on sqlite and jsonl", () => {
	for (const backend of ["sqlite", "jsonl"] as readonly PlanDbBackendKind[]) {
		const dataDir = makeTmp(`pi-bots-p2-sec-rb-${backend}-`);
		const { db, planHash } = seedOpPlan(dataDir, backend);
		try {
			const rbOpId = computeOperationId("t-rollback", planHash);
			expect(() =>
				db.transaction((tx) => {
					tx.putOperation({
						operationId: rbOpId,
						planId: "plan-op",
						ticketId: "t-rollback",
						planHash,
						status: "in_flight",
						shiftGeneration: 0,
						createdAt: "2026-12-16T00:00:00.000Z",
						updatedAt: "2026-12-16T00:00:00.000Z",
					});
					throw new Error("simulated crash mid-transaction");
				}),
			).toThrow(/simulated crash/);
			expect(db.getOperation("plan-op", rbOpId)).toBeUndefined();
			const ok = registerOperationId(db, { planId: "plan-op", ticketId: "t-rollback", planHash });
			expect(ok.status).toBe("in_flight");
		} finally {
			db.close();
		}
	}
});

it("persists in_flight and completed operationIds across crash/reopen on sqlite and jsonl", () => {
	for (const backend of ["sqlite", "jsonl"] as readonly PlanDbBackendKind[]) {
		const dataDir = makeTmp(`pi-bots-p2-sec-op-${backend}-`);
		const { db: db1, planHash } = seedOpPlan(dataDir, backend);
		const op = registerOperationId(db1, { planId: "plan-op", ticketId: "t-job", planHash });
		db1.close();

		const db2 = openPlanDb({ dataDir, backend });
		try {
			expect(db2.getOperation("plan-op", op.operationId)?.status).toBe("in_flight");
			expectShiftCode(
				() => assertOperationNotDuplicate(db2, "plan-op", "t-job", planHash),
				"DUPLICATE_OPERATION_ID",
			);
			expectShiftCode(
				() =>
					executeShiftHandover({
						db: db2,
						planId: "plan-op",
						ticketId: "t-job",
						fromModel: CLAUDE_OPUS,
						toModel: OPENAI_GPT,
						sessionState: QUIESCENT,
						auditedSummary: "Blocked by persisted in_flight op",
					}),
				"SESSION_NOT_QUIESCENT",
			);
			const completed1 = completeOperationId(db2, "plan-op", op.operationId, () => 1_700_000_000_000);
			const completed2 = completeOperationId(db2, "plan-op", op.operationId, () => 1_700_000_999_000);
			expect(completed2.completedAt).toBe(completed1.completedAt);
		} finally {
			db2.close();
		}

		const db3 = openPlanDb({ dataDir, backend });
		try {
			expect(db3.getOperation("plan-op", op.operationId)?.status).toBe("completed");
			expectShiftCode(
				() => assertOperationNotDuplicate(db3, "plan-op", "t-job", planHash),
				"DUPLICATE_OPERATION_ID",
			);
			const handover = executeShiftHandover({
				db: db3,
				planId: "plan-op",
				ticketId: "t-job",
				fromModel: CLAUDE_OPUS,
				toModel: OPENAI_GPT,
				sessionState: QUIESCENT,
				auditedSummary: "Allowed after op completed",
			});
			expect(handover.brief.doNotRedoOperationIds).toContain(op.operationId);
		} finally {
			db3.close();
		}
	}
});

it("blocks safeInPlaceSetModel on cross-vendor/cross-family even with allowInPlaceDowngrade:true and streaming", async () => {
	const db = openPlanDb({ dataDir: makeTmp("pi-bots-p2-sec-inplace-"), backend: "sqlite" });
	new ResearchPlanScheduler({ db }).createPlan({
		planId: "plan-in",
		swarmId: "swarm-in",
		title: "In-place setModel guard",
		rootBudgetLimit: 5000,
		tickets: [{ ticketId: "t-compute", kind: "task", title: "Compute" }],
	});
	try {
		const ticket = db.getTicket("plan-in", "t-compute");
		if (!ticket) throw new Error("missing ticket");
		let calls = 0;
		const countingOk = () => {
			calls += 1;
			return true;
		};
		await expectShiftCodeAsync(
			() =>
				safeInPlaceSetModel({
					ticket,
					fromModel: CLAUDE_OPUS,
					toModel: OPENAI_GPT,
					sessionState: QUIESCENT,
					allowInPlaceDowngrade: true,
					setModel: countingOk,
				}),
			"IN_PLACE_SET_MODEL_NOT_CERTIFIED",
		);
		await expectShiftCodeAsync(
			() =>
				safeInPlaceSetModel({
					ticket,
					fromModel: CLAUDE_35,
					toModel: CLAUDE_OPUS,
					sessionState: QUIESCENT,
					allowInPlaceDowngrade: true,
					setModel: countingOk,
				}),
			"IN_PLACE_SET_MODEL_NOT_CERTIFIED",
		);
		await expectShiftCodeAsync(
			() =>
				safeInPlaceSetModel({
					ticket,
					fromModel: CLAUDE_OPUS,
					toModel: CLAUDE_SONNET,
					sessionState: { isStreaming: true, pendingToolCalls: 0 },
					setModel: countingOk,
				}),
			"SESSION_NOT_QUIESCENT",
		);
		await expectShiftCodeAsync(
			() =>
				safeInPlaceSetModel({
					ticket,
					fromModel: CLAUDE_OPUS,
					toModel: CLAUDE_SONNET,
					sessionState: QUIESCENT,
					allowInPlaceDowngrade: false,
					setModel: countingOk,
				}),
			"IN_PLACE_SET_MODEL_NOT_CERTIFIED",
		);
		expect(calls).toBe(0);
	} finally {
		db.close();
	}
});

it("wraps setModel throws as SET_MODEL_REJECTED, avoids duplicate-ID false positives, and rejects unknown APIs", async () => {
	const db = openPlanDb({ dataDir: makeTmp("pi-bots-p2-sec-throw-"), backend: "sqlite" });
	new ResearchPlanScheduler({ db }).createPlan({
		planId: "plan-th",
		swarmId: "swarm-th",
		title: "Throw guard",
		rootBudgetLimit: 5000,
		tickets: [{ ticketId: "t-compute", kind: "task", title: "Compute" }],
	});
	try {
		const ticket = db.getTicket("plan-th", "t-compute");
		if (!ticket) throw new Error("missing ticket");
		await expectShiftCodeAsync(
			() =>
				safeInPlaceSetModel({
					ticket,
					fromModel: CLAUDE_OPUS,
					toModel: CLAUDE_SONNET,
					sessionState: QUIESCENT,
					setModel: () => {
						throw new Error("missing API credentials");
					},
				}),
			"SET_MODEL_REJECTED",
		);
		const dupSame = detectToolCallIdTruncationCollisions(
			["call_x".repeat(15), "call_x".repeat(15)],
			"anthropic-messages",
		);
		expect(dupSame.hasCollision).toBe(false);
		expect(() =>
			evaluateModelSwitchMatrix(CLAUDE_OPUS, { ...OPENAI_GPT, api: "unknown-api" as EndpointApiKind }),
		).toThrow(/Unsupported endpoint API/);
	} finally {
		db.close();
	}
});
