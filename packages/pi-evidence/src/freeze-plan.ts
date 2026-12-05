import { mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { asRecord, readBoundedText } from "@gyoungwe/node-runtime/json-guard";
import { resolveTrustedDir, resolveTrustedPath } from "@gyoungwe/node-runtime/path-safety";
import { type FrozenAnalysisPlan, freezeBioStudyPlan, validateFrozenAnalysisPlan } from "./study-plan.js";

export const DEFAULT_ANALYSIS_PLAN_FILENAME = "analysis-plan.json";

export interface FreezeAnalysisPlanResult {
	readonly planPath: string;
	readonly planSha256: string;
	readonly plan: FrozenAnalysisPlan;
}

async function resolvePlanTargetPath(
	trustedCwd: string,
	rawRunDir: unknown,
	rawOutputPath: unknown,
): Promise<string> {
	if (rawOutputPath !== undefined) {
		const outputPath = readBoundedText(rawOutputPath, "outputPath", {
			maxLength: 1024,
			requireString: true,
		});
		const target = await resolveTrustedPath(
			trustedCwd,
			outputPath,
			"outputPath",
			"trusted working directory",
		);
		await mkdir(dirname(target), { recursive: true });
		const trustedParent = await resolveTrustedDir(
			trustedCwd,
			dirname(target),
			"outputPath",
			"trusted working directory",
		);
		return join(trustedParent, target.slice(dirname(target).length).replace(/^[/\\]+/, ""));
	}
	const runDir =
		rawRunDir === undefined
			? trustedCwd
			: await resolveTrustedPath(
					trustedCwd,
					readBoundedText(rawRunDir, "runDir", { maxLength: 1024, requireString: true }),
					"runDir",
					"trusted working directory",
				);
	await mkdir(runDir, { recursive: true });
	const trustedRunDir = await resolveTrustedDir(trustedCwd, runDir, "runDir", "trusted working directory");
	return resolveTrustedPath(
		trustedRunDir,
		DEFAULT_ANALYSIS_PLAN_FILENAME,
		DEFAULT_ANALYSIS_PLAN_FILENAME,
		"trusted working directory",
	);
}

/** Freeze a bio study plan, atomically write analysis-plan.json, and read back to verify integrity. */
export async function freezeAnalysisPlanToWorkspace(
	rawInput: unknown,
	cwd: string,
): Promise<FreezeAnalysisPlanResult> {
	const input = asRecord(rawInput, "params");
	const planPayload = input.plan !== undefined ? input.plan : input;
	const frozen = freezeBioStudyPlan(planPayload);
	const trustedCwd = await realpath(cwd);
	const planPath = await resolvePlanTargetPath(trustedCwd, input.runDir, input.outputPath);
	await writeFileAtomic(planPath, `${JSON.stringify(frozen, null, "\t")}\n`);
	const persisted = JSON.parse(await readFile(planPath, "utf8")) as unknown;
	const verified = validateFrozenAnalysisPlan(persisted, frozen.planSha256);
	return {
		planPath,
		planSha256: verified.planSha256,
		plan: verified,
	};
}
