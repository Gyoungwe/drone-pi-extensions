import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { asRecord, readBoundedText } from "@gyoungwe/node-runtime/json-guard";
import { resolveTrustedDir, resolveTrustedPath } from "@gyoungwe/node-runtime/path-safety";
import { type FrozenAnalysisPlan, freezeBioStudyPlan, validateFrozenAnalysisPlan } from "./study-plan.js";

export const DEFAULT_ANALYSIS_PLAN_FILENAME = "analysis-plan.json";
export const DEFAULT_PLANS_DIR = ".pi/plans";

export interface FreezeAnalysisPlanResult {
	readonly planPath: string;
	readonly planSha256: string;
	readonly plan: FrozenAnalysisPlan;
	readonly preview?: boolean;
}

function safeStudySegment(studyId: string): string {
	const cleaned = studyId
		.trim()
		.replaceAll(/[^A-Za-z0-9._-]+/g, "-")
		.replaceAll(/^-+|-+$/g, "");
	return (cleaned || "study").slice(0, 96);
}

async function resolvePlanTargetPath(
	trustedCwd: string,
	rawRunDir: unknown,
	rawOutputPath: unknown,
	frozen: FrozenAnalysisPlan,
	ensureDir: boolean,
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
		if (!ensureDir) return target;
		await mkdir(dirname(target), { recursive: true });
		const trustedParent = await resolveTrustedDir(
			trustedCwd,
			dirname(target),
			"outputPath",
			"trusted working directory",
		);
		return join(trustedParent, target.slice(dirname(target).length).replace(/^[/\\]+/, ""));
	}
	if (rawRunDir === undefined) {
		const version = frozen.planVersion ?? 1;
		const relPath = join(
			DEFAULT_PLANS_DIR,
			`${safeStudySegment(frozen.studyId)}-v${version}.analysis-plan.json`,
		);
		const target = await resolveTrustedPath(trustedCwd, relPath, "planPath", "trusted working directory");
		if (!ensureDir) return target;
		await mkdir(dirname(target), { recursive: true });
		const trustedParent = await resolveTrustedDir(
			trustedCwd,
			dirname(target),
			"planPath",
			"trusted working directory",
		);
		return join(trustedParent, `${safeStudySegment(frozen.studyId)}-v${version}.analysis-plan.json`);
	}
	const runDir = await resolveTrustedPath(
		trustedCwd,
		readBoundedText(rawRunDir, "runDir", { maxLength: 1024, requireString: true }),
		"runDir",
		"trusted working directory",
	);
	if (!ensureDir) return join(runDir, DEFAULT_ANALYSIS_PLAN_FILENAME);
	await mkdir(runDir, { recursive: true });
	const trustedRunDir = await resolveTrustedDir(trustedCwd, runDir, "runDir", "trusted working directory");
	return resolveTrustedPath(
		trustedRunDir,
		DEFAULT_ANALYSIS_PLAN_FILENAME,
		DEFAULT_ANALYSIS_PLAN_FILENAME,
		"trusted working directory",
	);
}

async function assertNoPlanConflict(planPath: string, expectedSha256: string): Promise<void> {
	let existing: string;
	try {
		const stats = await lstat(planPath);
		if (stats.isSymbolicLink()) throw new Error(`Refusing to overwrite symlink at ${planPath}`);
		existing = await readFile(planPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(existing);
	} catch {
		throw new Error(`Refusing to overwrite conflicting existing file at ${planPath}`);
	}
	const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
	if (typeof record?.planSha256 === "string" && record.planSha256.toLowerCase() === expectedSha256) {
		return;
	}
	throw new Error(
		`Refusing to overwrite existing frozen analysis plan at ${planPath} with a different digest; bump planVersion or specify a new outputPath`,
	);
}

/** Freeze a bio study plan, atomically write analysis-plan.json, and read back to verify integrity. */
export async function freezeAnalysisPlanToWorkspace(
	rawInput: unknown,
	cwd: string,
): Promise<FreezeAnalysisPlanResult> {
	const input = asRecord(rawInput, "params");
	const preview = input.preview === true;
	const planPayload = input.plan !== undefined ? input.plan : input;
	const frozen = freezeBioStudyPlan(planPayload);
	const trustedCwd = await realpath(cwd);
	const planPath = await resolvePlanTargetPath(trustedCwd, input.runDir, input.outputPath, frozen, !preview);
	if (preview) {
		return {
			preview: true,
			planPath,
			planSha256: frozen.planSha256,
			plan: frozen,
		};
	}
	await assertNoPlanConflict(planPath, frozen.planSha256);
	await writeFileAtomic(planPath, `${JSON.stringify(frozen, null, "\t")}\n`);
	const persisted = JSON.parse(await readFile(planPath, "utf8")) as unknown;
	const verified = validateFrozenAnalysisPlan(persisted, frozen.planSha256);
	return {
		planPath,
		planSha256: verified.planSha256,
		plan: verified,
	};
}
