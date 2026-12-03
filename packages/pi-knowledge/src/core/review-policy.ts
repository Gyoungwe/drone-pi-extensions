import type { KnowledgeConfigApi } from "./config.js";

export type ReviewMode = "automatic" | "strict";
export interface ReviewModeReader {
	readReviewMode(): Promise<ReviewMode>;
}

/** Wiki review mode comes from `pi-knowledge.reviewMode`; the harness writes the user's choice there. */
export function createKnowledgeReviewPolicy(config: Pick<KnowledgeConfigApi, "settings">) {
	async function readReviewMode(): Promise<ReviewMode> {
		return config.settings().reviewMode;
	}
	return { readReviewMode };
}

export const advisoryCodes = new Set([
	"paper-citation-required",
	"search-required",
	"coverage-incomplete",
	"wiki-changed",
	"citation-required",
	"source-unread",
	"source-changed",
	"delivery-changed",
	"search-stale",
	"check-timeout",
	"not-prepared",
	"citation-invalid",
	"citation-budget",
]);
