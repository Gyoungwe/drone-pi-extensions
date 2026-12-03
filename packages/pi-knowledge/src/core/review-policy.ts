import type { KnowledgeConfigApi } from "./config.js";
import * as compatibilityConfig from "./config.js";
import { resolveKnowledgeSettings } from "./settings.js";

export type ReviewMode = "automatic" | "strict";

/** Wiki review mode comes from `pi-knowledge.reviewMode`; the harness writes the user's choice there. */
export function createKnowledgeReviewPolicy(config: Pick<KnowledgeConfigApi, "settings">) {
	async function readReviewMode(): Promise<ReviewMode> {
		return config.settings().reviewMode;
	}
	return { readReviewMode };
}

// pi-knowledge 0.2 compatibility; remove with the module facades in pi-knowledge 3.0.
export const { readReviewMode } = createKnowledgeReviewPolicy({
	settings: () => resolveKnowledgeSettings(compatibilityConfig.environmentSettings),
});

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
