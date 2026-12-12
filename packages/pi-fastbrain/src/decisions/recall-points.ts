import type { DecisionPointsConfig } from "../contracts.js";
import type { DecisionQuestionId } from "./questions.js";

/** Maps every registered decision question id to its independent settings toggle. */
export function isDecisionQuestionEnabled(
	points: DecisionPointsConfig,
	question: DecisionQuestionId,
): boolean {
	switch (question) {
		case "catalog-classify.v1":
			return points.catalogClassify;
		case "bot-dispatch.v1":
			return points.turnRouting;
		case "routine-screening.v1":
			return points.routineScreening;
		case "recall-gate.v1":
			return points.recallGate;
		case "recall-rerank.v1":
			return points.recallRerank;
		case "memory-write-gate.v1":
			return points.memoryWriteGate;
		case "tool-risk.v1":
			return true;
	}
}
