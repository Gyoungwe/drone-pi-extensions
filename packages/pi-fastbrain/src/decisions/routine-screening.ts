import type { DispatchEvent, RoutineScreeningInfo } from "../contracts.js";
import { createLogger } from "../log.js";
import type { DecisionPoint } from "./decision-point.js";
import { ROUTINE_RUN_MIN_SCORE } from "./questions.js";

const log = createLogger("decision-routine");

/** What the screen sees of a routine task: who runs it and what it does (user-written metadata only). */
export interface ScreenedRoutine {
	readonly botName: string;
	readonly routineName?: string;
	readonly goal: string;
}

/** The screen's verdict: run or not, the score and threshold for the log, and why when it fell back. */
export interface RoutineScreening {
	readonly run: boolean;
	readonly decision: DispatchEvent["decision"];
	readonly screening?: RoutineScreeningInfo;
	readonly reason?: string;
}

export type RoutineScreen = (routine: ScreenedRoutine) => Promise<RoutineScreening>;

const UNSCORED: DispatchEvent["decision"] = { score: null, threshold: null };

/**
 * Routine screening landing, asked by the host dispatcher before a routine run starts. It can only
 * hold a run back: a confident score below the threshold skips this run. Off, it is the base (runs,
 * nothing logged); keyless, failing or unsure, it runs as scheduled and the log says why.
 */
export function createRoutineScreen(point: Pick<DecisionPoint, "decide">): RoutineScreen {
	return async (routine) => {
		const decision = await point
			.decide({
				question: "routine-screening.v1",
				input: { bot: routine.botName, routine: routine.routineName ?? "", goal: routine.goal },
			})
			.catch((error: unknown) => {
				log.warn("routine screening failed; running as scheduled", { error: String(error) });
				return undefined;
			});
		if (!decision)
			return {
				run: true,
				decision: UNSCORED,
				screening: {
					source: "fallback",
					threshold: ROUTINE_RUN_MIN_SCORE,
					skipped: false,
					fallbackReason: "error",
				},
				reason: "screening-fallback: the decision check failed; ran as scheduled",
			};
		if (decision.source === "fallback")
			return decision.reason === "disabled"
				? { run: true, decision: UNSCORED }
				: {
						run: true,
						decision: UNSCORED,
						screening: {
							source: "fallback",
							...(decision.engine ? { engine: decision.engine } : {}),
							threshold: ROUTINE_RUN_MIN_SCORE,
							skipped: false,
							...(decision.reason ? { fallbackReason: decision.reason } : {}),
						},
						reason: `screening-fallback: decision model unavailable (${decision.reason}); ran as scheduled`,
					};
		const score = Number(decision.verdicts.worth?.value);
		const confidence = decision.verdicts.worth?.confidence;
		const scored = { score, threshold: ROUTINE_RUN_MIN_SCORE };
		const skipped = score < ROUTINE_RUN_MIN_SCORE;
		const screening: RoutineScreeningInfo = {
			source: "model",
			...(decision.engine ? { engine: decision.engine } : {}),
			score,
			threshold: ROUTINE_RUN_MIN_SCORE,
			...(typeof confidence === "number" ? { confidence } : {}),
			skipped,
		};
		return skipped
			? {
					run: false,
					decision: scored,
					screening,
					reason: `screened-out: the decision model scored this run ${score.toFixed(2)}, below the threshold ${ROUTINE_RUN_MIN_SCORE}`,
				}
			: { run: true, decision: scored, screening };
	};
}
