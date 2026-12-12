import { describe, expect, it } from "vitest";
import { askDecisionModel, readVerdicts } from "./client.js";
import { DECISION_QUESTIONS } from "./questions.js";

const SCREENING = DECISION_QUESTIONS["routine-screening.v1"];
const STATE = { bot: "literature", routine: "weekly", goal: "Check papers" };
const LEGEND = { "0": "not worth running", "1": "unclear", "2": "worth running" };

function mockJsonFetch(body: unknown, status = 200): typeof fetch {
	return async () =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
}

function askWithMock(baseUrl: string, model: string, body: unknown) {
	return askDecisionModel(
		{ baseUrl, model, apiKey: "test-token", timeoutMs: 3_000, fetch: mockJsonFetch(body) },
		SCREENING,
		{ state: STATE, questions: SCREENING.questions },
	);
}

describe("cloud TypeSafe score normalization", () => {
	it("normalizes cloud high (>1) and low (<=1) scores with legend into [0, 1]", async () => {
		const high = await askWithMock("https://api.typesafe.ai/v1/", "jev-preview", {
			model: "jev-1.14.0",
			usage: { input_tokens: 338, output_tokens: 17 },
			answers: { worth: { type: "score", score: 1.62, confidence: 0.78, legend: LEGEND } },
		});
		expect(high.ok).toBe(true);
		if (high.ok) {
			expect(high.verdicts.worth?.value).toBeCloseTo(0.81, 4);
			expect(high.resolvedModel).toBe("jev-1.14.0");
		}
		const low = await askWithMock("https://api.typesafe.ai/v1/", "jev-preview", {
			model: "jev-1.14.0",
			answers: { worth: { type: "score", score: 0.18, confidence: 0.73, legend: LEGEND } },
		});
		expect(low.ok).toBe(true);
		if (low.ok) expect(low.verdicts.worth?.value).toBeCloseTo(0.09, 4);
	});
});

describe("local Laya and direct readVerdicts score normalization", () => {
	it("preserves already-normalized [0, 1] local Laya scores without legend", async () => {
		const local = await askWithMock("http://127.0.0.1:43210/v1", "drone-laya-zh-en-v1", {
			id: "laya-abc",
			model: "drone-laya-zh-en-v1",
			answers: { worth: { type: "score", score: 0.5986, confidence: 0.7768 } },
		});
		expect(local.ok).toBe(true);
		if (local.ok) expect(local.verdicts.worth?.value).toBeCloseTo(0.5986, 4);
	});

	it("rejects out-of-unit (>1) scores without legend as malformed while normalizing with legend", async () => {
		const withoutLegend = await askWithMock("http://127.0.0.1:43210/v1", "drone-laya-zh-en-v1", {
			id: "laya-bad",
			model: "drone-laya-zh-en-v1",
			answers: { worth: { type: "score", score: 1.5, confidence: 0.8 } },
		});
		expect(withoutLegend).toMatchObject({ ok: false, reason: "malformed" });

		const withLegend = await askWithMock("https://api.typesafe.ai/v1/", "jev-preview", {
			model: "jev-1.14.0",
			answers: { worth: { type: "score", score: 1.5, confidence: 0.8, legend: LEGEND } },
		});
		expect(withLegend.ok).toBe(true);
		if (withLegend.ok) expect(withLegend.verdicts.worth?.value).toBeCloseTo(0.75, 4);
	});

	it("normalizes direct readVerdicts scores only when legend is declared and rejects out-of-range scores", () => {
		expect(
			readVerdicts(SCREENING, { worth: { type: "score", score: 1.5, confidence: 0.65 } }),
		).toBeUndefined();
		const withLegend = readVerdicts(
			SCREENING,
			{ worth: { type: "score", score: 1.5, confidence: 0.65 } },
			new Set(["worth"]),
		);
		expect(withLegend?.worth?.value).toBeCloseTo(0.75, 4);
		expect(
			readVerdicts(SCREENING, { worth: { type: "score", score: 2.5, confidence: 0.8 } }, new Set(["worth"])),
		).toBeUndefined();
		expect(
			readVerdicts(SCREENING, { worth: { type: "score", score: -0.1, confidence: 0.8 } }),
		).toBeUndefined();
	});
});
