import { createHash } from "node:crypto";
import type { ClassifierContext } from "@earendil-works/pi-ai";
import { DECISION_QUESTIONS, type DecisionQuestionId } from "./questions.js";
import { type ScrubKind, scrubCommand } from "./scrub.js";

/** What leaves the machine for one question, and what was cut on the way. */
export interface DecisionEgress {
	readonly context: ClassifierContext;
	/** Input fields dropped because the question does not declare them or they are not text. */
	readonly dropped: readonly string[];
	/** Declared fields cut to their length limit. */
	readonly truncated: readonly string[];
	/** Replacements made by scrubbing, by kind; the replaced text is not kept. */
	readonly scrubbed: Readonly<Partial<Record<ScrubKind, number>>>;
}

/**
 * The exact classifier context a question sends for an input. Only fields the question declares,
 * only strings, each scrubbed and then cut to its limit; everything else is dropped and counted.
 * Pure: tests use it to see what would be sent.
 */
export function decisionEgress(
	questionId: DecisionQuestionId,
	input: Readonly<Record<string, unknown>>,
): DecisionEgress {
	const spec = DECISION_QUESTIONS[questionId];
	const state: Record<string, string> = {};
	const dropped: string[] = [];
	const truncated: string[] = [];
	const scrubbed: Partial<Record<ScrubKind, number>> = {};
	for (const [field, value] of Object.entries(input)) {
		const limit = Object.hasOwn(spec.egress, field) ? spec.egress[field] : undefined;
		if (limit === undefined) {
			dropped.push(field);
			continue;
		}
		if (typeof value === "boolean") {
			state[field] = value ? "true" : "false";
			continue;
		}
		if (typeof value !== "string") {
			dropped.push(field);
			continue;
		}
		// Every text field goes through the same scrubbing (commands, request text, titles) before it is cut.
		const clean = scrubCommand(value);
		for (const [kind, n] of Object.entries(clean.counts) as [ScrubKind, number][])
			scrubbed[kind] = (scrubbed[kind] ?? 0) + n;
		if (clean.text.length > limit) truncated.push(field);
		state[field] = clean.text.slice(0, limit);
	}
	return { context: { state, questions: { ...spec.questions } }, dropped, truncated, scrubbed };
}

/** Hash and size of the state sent; the trail keeps these instead of the text. */
export function egressFingerprint(context: ClassifierContext): { sha256: string; chars: number } {
	const text = JSON.stringify(context.state);
	return { sha256: createHash("sha256").update(text).digest("hex"), chars: text.length };
}
