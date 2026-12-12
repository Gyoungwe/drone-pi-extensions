import { createDecisionPoint } from "./decisions/decision-point.js";
import { createLocalLayaRuntime } from "./decisions/local-laya-runtime.js";
import { createRoutineScreen } from "./decisions/routine-screening.js";
import type { TeacherModelRunner } from "./decisions/teacher-judge.js";
export function openService(agentDir: () => string, teacherRunner?: TeacherModelRunner) {
	const localLaya = createLocalLayaRuntime({ agentDir });
	const decisionModel = createDecisionPoint({ agentDir, localLaya, teacherRunner });
	return { decisionModel, localLaya, screen: createRoutineScreen(decisionModel) };
}
