import type { HandoffStep, HandoffStepStatus, HandoffStepsSummary } from "../types.js";

const VALID_STEP_STATUSES = new Set<HandoffStepStatus>(["done", "skipped", "blocked"]);

export function parseHandoffSteps(
	rawSteps: unknown,
	rawExpectedSteps: unknown,
): { steps?: HandoffStep[]; stepsSummary?: HandoffStepsSummary } {
	if (rawSteps === undefined && rawExpectedSteps === undefined) {
		return {};
	}

	let expected: number | undefined;
	if (rawExpectedSteps !== undefined) {
		if (typeof rawExpectedSteps !== "number" || !Number.isInteger(rawExpectedSteps) || rawExpectedSteps < 1) {
			throw new Error("handoff_report expectedSteps must be a positive integer (>= 1).");
		}
		expected = rawExpectedSteps;
	}

	const byNumber = new Map<number, HandoffStep>();
	if (rawSteps !== undefined) {
		if (!Array.isArray(rawSteps)) {
			throw new Error("handoff_report steps must be an array.");
		}
		for (const entry of rawSteps) {
			if (!entry || typeof entry !== "object") {
				throw new Error("Each entry in handoff_report steps must be an object.");
			}
			const rec = entry as Record<string, unknown>;
			if (typeof rec.n !== "number" || !Number.isInteger(rec.n) || rec.n < 1) {
				throw new Error("Each step.n in handoff_report steps must be a positive integer (>= 1).");
			}
			if (typeof rec.status !== "string" || !VALID_STEP_STATUSES.has(rec.status as HandoffStepStatus)) {
				throw new Error('Each step.status in handoff_report steps must be "done", "skipped", or "blocked".');
			}
			const note = typeof rec.note === "string" && rec.note.trim().length > 0 ? rec.note.trim() : undefined;
			byNumber.set(rec.n, {
				n: rec.n,
				status: rec.status as HandoffStepStatus,
				...(note ? { note } : {}),
			});
		}
	}

	const steps = [...byNumber.values()].sort((a, b) => a.n - b.n);
	const done = steps.filter((s) => s.status === "done").length;
	const skipped = steps.filter((s) => s.status === "skipped").length;
	const blocked = steps.filter((s) => s.status === "blocked").length;
	const reported = steps.length;

	const missingSteps: number[] = [];
	if (expected !== undefined) {
		for (let i = 1; i <= expected; i += 1) {
			if (!byNumber.has(i)) missingSteps.push(i);
		}
	}

	const reasons: string[] = [];
	if (expected !== undefined && reported < expected) {
		reasons.push(`reported ${reported} of ${expected} expected steps`);
	}
	if (missingSteps.length > 0) {
		reasons.push(`missing step(s): ${missingSteps.join(", ")}`);
	}
	if (blocked > 0) {
		const blockedNums = steps.filter((s) => s.status === "blocked").map((s) => s.n);
		reasons.push(`blocked step(s): ${blockedNums.join(", ")}`);
	}
	const incomplete = reasons.length > 0;

	const stepsSummary: HandoffStepsSummary = {
		reported,
		done,
		skipped,
		blocked,
		...(expected !== undefined ? { expected } : {}),
		...(missingSteps.length > 0 ? { missingSteps } : {}),
		incomplete,
		...(incomplete ? { incompleteReason: reasons.join("; ") } : {}),
	};

	return { steps, stepsSummary };
}
