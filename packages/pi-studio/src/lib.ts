import { runStudioCheck } from "./check.js";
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
	type StudioVerifyDetails,
	type StudioVerifyExecRunner,
	type StudioVerifyTargetKind,
	type VerifyCheckItem,
} from "./contracts.js";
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
export type { StudioVerifyInput } from "./verify.js";
export {
	createFullVerifyExecRunner,
	runCliLintChecks,
	runLegacyScanCheck,
	runMcpStdioHandshake,
} from "./verify-exec.js";

/** Runs studio_verify with the full Node subprocess runner enabled by default. */
export async function runStudioVerify(input: StudioVerifyInput) {
	return runStudioVerifyCore(input, createFullVerifyExecRunner());
}

export const STUDIO_TOOL_NAMES = ["studio_check", "studio_import", "studio_verify"] as const;
export const checkCapabilities = runStudioCheck;
