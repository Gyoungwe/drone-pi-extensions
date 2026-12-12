import {
	confidentAnswers,
	enabledDecisionPoint,
	type FakeReply,
	type FakeRequest,
	startFakeDecisionService,
} from "./decision-fake-server.js";

/** The seven ways a landing gets no usable model answer (T662's list). */
export const SEVEN_FAILURES = [
	"disabled",
	"no-key",
	"network",
	"timeout",
	"http-error",
	"malformed",
	"low-confidence",
] as const;
export type LandingFailure = (typeof SEVEN_FAILURES)[number];

/** How the fake service answers for each failure (a refused connection and the off/keyless cases never get here). */
function replyFor(failure: LandingFailure): (request: FakeRequest) => FakeReply {
	if (failure === "low-confidence")
		return (request) => ({ json: { answers: confidentAnswers(request.body.questions, [], 0.55) } });
	if (failure === "http-error") return () => ({ status: 500, text: "boom" });
	if (failure === "malformed") return () => ({ json: { answers: {} } });
	return failure === "timeout" ? () => "hang" : () => ({ json: {} });
}

/** A local fake service and a decision point set up to end in `failure`; the fake counts requests. */
export async function failingPoint(failure: LandingFailure, closers: (() => Promise<void>)[]) {
	const fake = await startFakeDecisionService(replyFor(failure));
	closers.push(fake.close);
	if (failure === "network") await fake.close();
	const { point, agentDir } = await enabledDecisionPoint(fake.baseUrl, {
		key: failure !== "no-key",
		timeoutMs: failure === "timeout" ? 200 : 1500,
	});
	if (failure === "disabled") await point.saveSettings({ enabled: false });
	return { point, fake, agentDir };
}

/** A decision point answering every request with `answers(request)`, enabled and keyed. */
export async function answeringPoint(
	answers: (request: FakeRequest) => Record<string, unknown>,
	closers: (() => Promise<void>)[],
) {
	const fake = await startFakeDecisionService((request) => ({ json: { answers: answers(request) } }));
	closers.push(fake.close);
	return { ...(await enabledDecisionPoint(fake.baseUrl)), fake };
}

/** Wire answer for one sub-question. */
export function wire(
	type: string,
	value: boolean | string | number,
	confidence = 0.92,
): Record<string, unknown> {
	if (type === "noul") return { type, noul: value ? confidence : 1 - confidence };
	if (type === "choice")
		return { type, choice: value, probabilities: { [String(value)]: confidence }, confidence };
	return { type, score: value, confidence };
}
