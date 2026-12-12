import { afterEach, describe, expect, it } from "vitest";
import { DECISION_QUESTIONS, ROUTINE_RUN_MIN_SCORE } from "../src/decisions/questions.js";
import { createRoutineScreen } from "../src/decisions/routine-screening.js";
import { answeringPoint, failingPoint, SEVEN_FAILURES, wire } from "./decision-landing-cases.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const ROUTINE = { botName: "literature", routineName: "new papers", goal: "Find new zebrafish heart papers" };
const scoring =
	(score: number, confidence = 0.92) =>
	() => ({ worth: wire("score", score, confidence) });

describe("routine screening landing", () => {
	it("registers a worth score whose fallback runs as scheduled", () => {
		expect(DECISION_QUESTIONS["routine-screening.v1"].fallback({})).toEqual({ worth: 1 });
		expect(DECISION_QUESTIONS["routine-screening.v1"].egress).toEqual({ bot: 64, routine: 80, goal: 400 });
	});

	it("feature off: runs, nothing recorded, no request (the base)", async () => {
		const { point, fake } = await failingPoint("disabled", closers);
		expect(await createRoutineScreen(point)(ROUTINE)).toEqual({
			run: true,
			decision: { score: null, threshold: null },
		});
		expect(fake.requests).toHaveLength(0);
	});

	it.each(SEVEN_FAILURES.filter((failure) => failure !== "disabled"))(
		"%s: runs as scheduled and records why",
		async (failure) => {
			const { point, fake } = await failingPoint(failure, closers);
			const screened = await createRoutineScreen(point)(ROUTINE);
			expect(screened).toEqual({
				run: true,
				decision: { score: null, threshold: null },
				screening: {
					source: "fallback",
					engine: "hosted-jev",
					threshold: ROUTINE_RUN_MIN_SCORE,
					skipped: false,
					fallbackReason: failure,
				},
				reason: `screening-fallback: decision model unavailable (${failure}); ran as scheduled`,
			});
			if (failure === "no-key") expect(fake.requests).toHaveLength(0);
		},
	);

	it("a low score holds the run back with the score and threshold; a high score runs", async () => {
		const low = await answeringPoint(scoring(0.1), closers);
		expect(await createRoutineScreen(low.point)(ROUTINE)).toEqual({
			run: false,
			decision: { score: 0.1, threshold: ROUTINE_RUN_MIN_SCORE },
			screening: {
				source: "model",
				engine: "hosted-jev",
				score: 0.1,
				threshold: ROUTINE_RUN_MIN_SCORE,
				confidence: 0.92,
				skipped: true,
			},
			reason: `screened-out: the decision model scored this run 0.10, below the threshold ${ROUTINE_RUN_MIN_SCORE}`,
		});
		expect(low.fake.requests[0]?.body.state).toEqual({
			bot: "literature",
			routine: "new papers",
			goal: "Find new zebrafish heart papers",
		});
		const high = await answeringPoint(scoring(0.9), closers);
		expect(await createRoutineScreen(high.point)(ROUTINE)).toEqual({
			run: true,
			decision: { score: 0.9, threshold: ROUTINE_RUN_MIN_SCORE },
			screening: {
				source: "model",
				engine: "hosted-jev",
				score: 0.9,
				threshold: ROUTINE_RUN_MIN_SCORE,
				confidence: 0.92,
				skipped: false,
			},
		});
	});
});
