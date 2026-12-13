import type { ScriptsReview, SecurityFinding } from "./content-scan.js";
import type { SourceLockFileEntry } from "./source-lock.js";

export const STUDIO_NAMESPACE = {
	name: "pi-studio",
	description:
		"Search-before-build capability discovery, fail-closed import, and verification (技能导入/能力检查/扩展校验).",
	aliases: ["skill", "studio"],
} as const;

export const STUDIO_VERIFY_EXEC_TOPIC = "pi-studio:verify.exec/v1";

export type StudioCarrier = "existing" | "skill" | "pi-extension" | "mcp" | "hook";

export interface InstalledCapabilityMatch {
	kind: "skill" | "mcp" | "package";
	name: string;
	description: string;
	location: string;
}

export interface ReplacementSuggestion {
	packageName: string;
	replacement: string;
	source: "builtin" | "manifest";
	note?: string;
}

export interface StudioCheckDetails {
	v: 1;
	query: string;
	installedMatches: InstalledCapabilityMatch[];
	replacements: ReplacementSuggestion[];
	recommendedCarrier: StudioCarrier;
	rationale: string;
}

export type StudioImportMode = "preview" | "apply";
export type StudioImportSourceKind = "skill" | "script-wrapper";
export type StudioImportScope = "project" | "user";

export interface StudioImportDetails {
	v: 1;
	mode: StudioImportMode;
	sourceKind: StudioImportSourceKind;
	applied: boolean;
	resolvedSource: string;
	name: string;
	targetPath: string;
	sha256: string;
	bytes: number;
	reason?: string;
	preview?: string;
	commitSha?: string;
	files?: SourceLockFileEntry[];
	securityFindings?: SecurityFinding[];
	scriptsReview?: ScriptsReview;
	sourceLockPath?: string;
}

export type StudioVerifyTargetKind = "skill" | "pi-extension" | "mcp" | "hook";

export interface VerifyCheckItem {
	id: string;
	status: "pass" | "fail" | "skipped";
	message: string;
}

export interface StudioVerifyDetails {
	v: 1;
	targetKind: StudioVerifyTargetKind;
	target: string;
	ok: boolean;
	checks: VerifyCheckItem[];
}

export interface McpVerifyTarget {
	command: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
}

export type StudioVerifyExecRequest =
	| {
			v: 1;
			kind: "cli-lint";
			targetPath: string;
			cwd?: string;
			reply: (result: Promise<VerifyCheckItem[]>) => void;
	  }
	| {
			v: 1;
			kind: "mcp-handshake";
			mcp: McpVerifyTarget;
			reply: (result: Promise<VerifyCheckItem[]>) => void;
	  };

export interface StudioVerifyApprovalContext {
	hasUI: boolean;
	confirm?: (title: string, message: string) => Promise<boolean>;
}

export interface StudioVerifyExecRunner {
	runCliLint(targetPath: string, cwd?: string): Promise<VerifyCheckItem[]>;
	runMcpHandshake(mcp: McpVerifyTarget): Promise<VerifyCheckItem[]>;
}
