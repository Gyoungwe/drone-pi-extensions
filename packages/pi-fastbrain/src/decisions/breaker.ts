import type { ModelOutcome } from "./client.js";
import type { Decision, DecisionRequest } from "./decision-point.js";
import { type decisionEgress, egressFingerprint } from "./egress.js";
import type { DecisionRecord, DecisionStore } from "./store.js";

/** After this many slow or failed requests in a row, the service is skipped for a while (same fallback, no wait). */
const BREAKER_FAILURES = 3;
const BREAKER_PAUSE_MS = 30_000;
const TRANSPORT_FAILURES: ReadonlySet<string> = new Set(["network", "timeout", "http-error"]);

export type DecisionBreaker = ReturnType<typeof createDecisionBreaker>;

/** Scoped per engine: cloud outages must not pause the local Laya engine after a switch (and vice versa). */
export function createDecisionBreaker(now: () => number) {
	const state = { failures: 0, until: 0, last: undefined as ModelOutcome | undefined, scope: "" };
	const align = (scope = "typesafe-cloud") => {
		if (scope !== state.scope) Object.assign(state, { failures: 0, until: 0, last: undefined, scope });
	};
	return {
		paused(scope: string | undefined) {
			align(scope);
			return state.failures >= BREAKER_FAILURES && now() < state.until ? state.last : undefined;
		},
		record(outcome: ModelOutcome, scope: string | undefined) {
			align(scope);
			if (outcome.ok || !TRANSPORT_FAILURES.has(outcome.reason)) {
				state.failures = 0;
				return;
			}
			state.failures += 1;
			state.last = { ok: false, reason: outcome.reason };
			if (state.failures >= BREAKER_FAILURES) state.until = now() + BREAKER_PAUSE_MS;
		},
	};
}

function rawConfidencesFor(
	decision: Decision,
	outcome: ModelOutcome | undefined,
): Record<string, number> | undefined {
	if (decision.reason !== "low-confidence" || !outcome?.ok) return undefined;
	return Object.fromEntries(Object.entries(outcome.verdicts).map(([id, v]) => [id, v.confidence]));
}

export async function appendJudgeTrail(
	store: DecisionStore,
	params: {
		readonly startedIso: string;
		readonly request: DecisionRequest;
		readonly decision: Decision;
		readonly engine: "laya-local" | "hosted-jev";
		readonly outcome: ModelOutcome | undefined;
		readonly verdicts: DecisionRecord["verdicts"];
		readonly latencyMs: number;
		readonly egress: ReturnType<typeof decisionEgress>;
	},
): Promise<void> {
	const rawConfidences = rawConfidencesFor(params.decision, params.outcome);
	await store.append({
		t: params.startedIso,
		question: params.request.question,
		source: params.decision.source,
		engine: params.engine,
		...(params.decision.reason ? { reason: params.decision.reason } : {}),
		...(params.outcome && !params.outcome.ok && params.outcome.status !== undefined
			? { status: params.outcome.status }
			: {}),
		verdicts: params.verdicts,
		...(rawConfidences ? { rawConfidences } : {}),
		latencyMs: params.latencyMs,
		...(params.outcome?.usage ? { usage: params.outcome.usage } : {}),
		sent: egressFingerprint(params.egress.context),
		dropped: params.egress.dropped.length,
		truncated: params.egress.truncated.length,
		scrubbed: params.egress.scrubbed,
	});
}
