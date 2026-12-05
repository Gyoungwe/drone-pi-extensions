import { runStudioCheck } from "./check.js";
import type { StudioVerifyApprovalContext } from "./contracts.js";
import type { StudioVerifyInput } from "./verify.js";
import { runStudioVerify as runStudioVerifyCore } from "./verify.js";
import { createFullVerifyExecRunner } from "./verify-exec.js";

export { runStudioCheck, type StudioCheckOptions } from "./check.js";
export {
	type InstalledCapabilityMatch,
	type McpVerifyTarget,
	type ReplacementSuggestion,
	STUDIO_NAMESPACE,
	STUDIO_VERIFY_EXEC_TOPIC,
	type StudioCarrier,
	type StudioCheckDetails,
	type StudioImportDetails,
	type StudioImportMode,
	type StudioImportScope,
	type StudioImportSourceKind,
	type StudioVerifyApprovalContext,
	type StudioVerifyDetails,
	type StudioVerifyExecRunner,
	type StudioVerifyTargetKind,
	type VerifyCheckItem,
} from "./contracts.js";
export {
	assertVerifiedTrajectory,
	type DistillReviewVerdict,
	type DistillSkillApprovalContext,
	type DistillSkillDetails,
	type DistillSkillInput,
	type DistillSkillOptions,
	MAX_DISTILLED_BODY_BYTES,
	MAX_DISTILLED_DESCRIPTION_CHARS,
	renderDistilledSkillMarkdown,
	runStudioDistillSkill,
	verifySkillDirectory,
} from "./distill-skill.js";
export {
	extractSkillRelativeRefs,
	isPathInside,
	isValidSlug,
	type ParsedSkillDocument,
	parseSkillDocument,
	resolveAgentDir,
	sha256Text,
} from "./frontmatter.js";
export {
	runStudioImport,
	type StudioImportApprovalContext,
	type StudioImportInput,
	type StudioImportOptions,
} from "./import.js";
export { buildScriptWrapperImport, MAX_IMPORT_BYTES, resolveSkillImport } from "./import-source.js";
export { findNativeReplacements } from "./replacements.js";
export { assertSafeHttpsUrl, isPrivateOrReservedIp } from "./url-guard.js";
export type { StudioVerifyInput } from "./verify.js";
export {
	createFullVerifyExecRunner,
	runCliLintChecks,
	runMcpStdioHandshake,
} from "./verify-exec.js";

/** Runs studio_verify with the full Node subprocess runner enabled by default. */
export async function runStudioVerify(input: StudioVerifyInput, approval?: StudioVerifyApprovalContext) {
	return runStudioVerifyCore(input, createFullVerifyExecRunner(), approval);
}

export const STUDIO_TOOL_NAMES = [
	"studio_check",
	"studio_distill_skill",
	"studio_import",
	"studio_verify",
] as const;
export const checkCapabilities = runStudioCheck;
