import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCalibrationSamples, runCalibration } from "../src/decisions/calibration.js";
import { DECISION_QUESTIONS, type DecisionValue, DISPATCH_ROUTES } from "../src/decisions/questions.js";
import {
	enabledDecisionPoint,
	type FakeReply,
	type FakeRequest,
	startFakeDecisionService,
} from "./decision-fake-server.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
});

async function pointAnswering(reply: (request: FakeRequest) => FakeReply) {
	const service = await startFakeDecisionService(reply);
	closers.push(service.close);
	return { ...(await enabledDecisionPoint(service.baseUrl)), service };
}

/** Wire answer for one sub-question with a given value. */
function wire(type: string, value: DecisionValue, confidence = 0.95): Record<string, unknown> {
	if (type === "noul") return { type, noul: value ? confidence : 1 - confidence };
	if (type === "choice")
		return { type, choice: value, probabilities: { [String(value)]: confidence }, confidence };
	return { type, score: value, confidence };
}

describe("registered questions", () => {
	it("every question has a stable id, a threshold, declared egress and a fallback for each sub-question", () => {
		for (const [id, spec] of Object.entries(DECISION_QUESTIONS)) {
			expect(id).toMatch(/^[a-z-]+\.v\d+$/);
			expect(spec.threshold).toBeGreaterThan(0.5);
			expect(Object.keys(spec.egress).length).toBeGreaterThan(0);
			expect(Object.keys(spec.fallback({})).sort()).toEqual(Object.keys(spec.questions).sort());
			for (const question of Object.values(spec.questions)) expect(question.type).toBe(spec.kind);
		}
	});

	it("bot dispatch: picks one registered bot playbook or none; the fallback suggests nothing", async () => {
		const { point, service } = await pointAnswering(() => ({
			json: { answers: { route: wire("choice", "analysis/differential-expression") } },
		}));
		const input = {
			request: "Run DE on the counts",
			candidates: "analysis/differential-expression: analysis bot.",
		};
		expect(await point.decide({ question: "bot-dispatch.v1", input })).toMatchObject({
			source: "model",
			verdicts: { route: { value: "analysis/differential-expression", confidence: 0.95 } },
		});
		const criteria = service.requests[0]?.body.questions.route as unknown as {
			criteria: Record<string, string>;
		};
		expect(Object.keys(criteria.criteria)).toEqual(["none", ...Object.keys(DISPATCH_ROUTES)]);
		expect(DECISION_QUESTIONS["bot-dispatch.v1"].fallback({})).toEqual({ route: "none" });
	});

	it("routine screening: a worth score from bot, routine and goal; the fallback runs as scheduled", async () => {
		const { point, service } = await pointAnswering(() => ({
			json: { answers: { worth: wire("score", 0.8) } },
		}));
		const input = { bot: "literature", routine: "new papers", goal: "zebrafish heart", pdfText: "FULL" };
		const decision = await point.decide({ question: "routine-screening.v1", input });
		expect(decision.verdicts.worth).toEqual({ value: 0.8, confidence: 0.95 });
		expect(service.requests[0]?.raw).not.toContain("FULL");
		expect(DECISION_QUESTIONS["routine-screening.v1"].fallback({})).toEqual({ worth: 1 });
	});
});

describe("calibration gate", () => {
	const samples = parseCalibrationSamples(
		JSON.parse(readFileSync(join(__dirname, "fixtures/decision-calibration.json"), "utf8")),
	);

	const OPPOSITE: Record<string, string> = {
		none: "analysis/differential-expression",
		"analysis/differential-expression": "none",
		"review/result-review": "none",
	};
	const flipped = (value: DecisionValue): DecisionValue =>
		typeof value === "boolean" ? !value : typeof value === "number" ? 1 - value : (OPPOSITE[value] ?? value);
	const unlabeled = (type: string): DecisionValue => (type === "noul" ? false : type === "score" ? 0 : "");

	/** A fake service that answers each sample with its label; samples in `wrong` get the opposite. */
	function labelled(wrong: ReadonlySet<number>) {
		let index = 0;
		return (request: FakeRequest): FakeReply => {
			const sample = samples[index];
			const flip = wrong.has(index);
			index += 1;
			const answers = Object.fromEntries(
				Object.entries(request.body.questions).map(([id, q]) => {
					const expected = sample.expected[id] ?? unlabeled(q.type);
					return [id, wire(q.type, flip ? flipped(expected) : expected)];
				}),
			);
			return { json: { answers } };
		};
	}

	it("passes when every labeled sample is answered right", async () => {
		const { point } = await pointAnswering(labelled(new Set()));
		const report = await runCalibration(point, samples, 0.9);
		expect(report).toMatchObject({
			total: samples.length,
			correct: samples.length,
			passed: true,
			failed: [],
		});
	});

	it("fails when part of the samples are answered wrongly", async () => {
		const { point } = await pointAnswering(labelled(new Set([0, 2, 5, 9])));
		const report = await runCalibration(point, samples, 0.9);
		expect(report).toMatchObject({ passed: false, failed: [0, 2, 5, 9] });
		expect(report.accuracy).toBeCloseTo((samples.length - 4) / samples.length);
	});

	it("rejects samples for unregistered questions", () => {
		expect(() => parseCalibrationSamples([{ question: "free-form", input: {}, expected: {} }])).toThrow(
			/unknown question/,
		);
	});
});
