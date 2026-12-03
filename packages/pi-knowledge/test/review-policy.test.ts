import { describe, expect, it } from "vitest";
import { createKnowledgeConfigApi } from "../src/core/config.js";
import { advisoryCodes, createKnowledgeReviewPolicy } from "../src/core/review-policy.js";

const policyFor = (own: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) =>
	createKnowledgeReviewPolicy(
		createKnowledgeConfigApi(undefined, null, { settings: () => ({ "pi-knowledge": own }), env }),
	);

describe("review policy", () => {
	it("defaults to automatic and follows pi-knowledge.reviewMode", async () => {
		expect(await policyFor({}).readReviewMode()).toBe("automatic");
		expect(await policyFor({ reviewMode: "strict" }).readReviewMode()).toBe("strict");
	});

	it("lets PI_KNOWLEDGE_REVIEW_MODE override settings", async () => {
		expect(
			await policyFor({ reviewMode: "strict" }, { PI_KNOWLEDGE_REVIEW_MODE: "automatic" }).readReviewMode(),
		).toBe("automatic");
	});

	it("rejects an unknown mode instead of silently relaxing review", async () => {
		await expect(policyFor({ reviewMode: "off" }).readReviewMode()).rejects.toThrow("reviewMode");
	});

	it("publishes the stable advisory code set", () => {
		expect(advisoryCodes.has("citation-required")).toBe(true);
		expect(advisoryCodes.has("unknown-code")).toBe(false);
		expect(advisoryCodes.size).toBe(13);
	});
});
