import { runStudioCheck } from "./check.js";
import type { StudioVerifyApprovalContext } from "./contracts.js";
import type { StudioVerifyInput } from "./verify.js";
import { runStudioVerify as runStudioVerifyCore } from "./verify.js";
import { createFullVerifyExecRunner } from "./verify-exec.js";

export {
	loadLocalSkillBundle,
	MAX_BUNDLE_FILE_BYTES,
	MAX_BUNDLE_FILES,
	MAX_BUNDLE_TOTAL_BYTES,
	type ResolvedSkillBundle,
	type ResolveSkillBundleOptions,
	resolveSkillBundle,
	type SkillBundleFile,
} from "./bundle-import.js";
export { runStudioCheck, type StudioCheckOptions } from "./check.js";
export {
	assertSafeBundleRelativePath,
	assertUniqueBundlePaths,
	buildScriptsReview,
	hasBlockingSecurityFindings,
	hasControlChars,
	isAllowedSkillBundlePath,
	isExecutableScriptPath,
	MAX_BUNDLE_DEPTH,
	type ScannableBundleFile,
	type ScriptReviewFile,
	type ScriptsReview,
	type SecurityFinding,
	type SecurityFindingKind,
	type SecurityFindingSeverity,
	scanBundleSecurity,
	scanTextSecurity,
} from "./content-scan.js";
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
	type DistillSkillPreviewInput,
	type DistillSkillPreviewResult,
	MAX_DISTILLED_BODY_BYTES,
	MAX_DISTILLED_DESCRIPTION_CHARS,
	previewDistilledSkill,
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
	formatImportSummary,
	runStudioImport,
	type StudioImportApprovalContext,
	type StudioImportInput,
	type StudioImportOptions,
} from "./import.js";
export { buildScriptWrapperImport, MAX_IMPORT_BYTES, resolveSkillImport } from "./import-source.js";
export {
	type MarketplaceMcpServerEntry,
	type MarketplaceSkillRef,
	type ParsedClaudeMarketplace,
	type ParsedClaudePlugin,
	parseClaudeMarketplace,
	parsePluginMcpJson,
} from "./marketplace.js";
export { findNativeReplacements } from "./replacements.js";
export {
	type GitHubTreeItem,
	marketplaceToCatalogEntries,
	PRESET_RESEARCH_SKILL_SOURCES,
	type PresetSkillSource,
	type PresetSkillSourceKind,
	parseGitHubTreeToSkillCatalog,
	type SkillCatalogEntry,
} from "./skill-catalog.js";
export {
	type AtomicBundleInstallOptions,
	type AtomicBundleInstallResult,
	type BundleInstallFile,
	buildDroneSourceLock,
	computeBundleDigest,
	DRONE_SOURCE_LOCK_FILENAME,
	type DroneSourceLockV1,
	installSkillBundleAtomic,
	readDroneSourceLock,
	type SourceLockFileEntry,
} from "./source-lock.js";
export {
	assertSafeHttpsUrl,
	fetchSafeHttpsBuffer,
	fetchSafeHttpsText,
	isPrivateOrReservedIp,
} from "./url-guard.js";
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
