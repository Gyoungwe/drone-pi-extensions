import { mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { assertNoSymlinkEscape, assertNoSymlinkSegments } from "@gyoungwe/node-runtime/path-safety";
import { type ResolvedSkillBundle, resolveSkillBundle } from "./bundle-import.js";
import { buildScriptsReview, hasBlockingSecurityFindings, scanBundleSecurity } from "./content-scan.js";
import type {
	StudioImportDetails,
	StudioImportMode,
	StudioImportScope,
	StudioImportSourceKind,
} from "./contracts.js";
import {
	extractSkillRelativeRefs,
	isPathInside,
	isValidSlug,
	parseSkillDocument,
	resolveAgentDir,
	sha256Text,
} from "./frontmatter.js";
import { buildScriptWrapperImport, resolveSkillImport } from "./import-source.js";
import { buildDroneSourceLock, installSkillBundleAtomic } from "./source-lock.js";
import type { DnsLookupFn } from "./url-guard.js";

export interface StudioImportOptions {
	agentDir?: string;
	fetchImpl?: typeof fetch;
	lookupImpl?: DnsLookupFn;
	approveToken?: string;
}

export interface StudioImportApprovalContext {
	hasUI: boolean;
	confirm?: (title: string, message: string) => Promise<boolean>;
}

export interface StudioImportInput {
	mode: StudioImportMode;
	sourceKind: StudioImportSourceKind;
	source: string;
	scope?: StudioImportScope;
	name?: string;
	cwd?: string;
	expectedSha256?: string;
	approvalToken?: string;
	overwrite?: boolean;
	bundle?: boolean;
}

function computeTargetPath(
	sourceKind: StudioImportSourceKind,
	name: string,
	scope: StudioImportScope,
	cwd: string,
	agentDir: string,
): { baseRoot: string; allowedRoot: string; targetPath: string } {
	if (!isValidSlug(name)) {
		throw new Error(`Unsafe target name "${name}" rejected.`);
	}
	if (sourceKind === "skill") {
		const baseRoot = scope === "user" ? agentDir : cwd;
		const allowedRoot = scope === "user" ? join(agentDir, "skills") : join(cwd, ".pi", "skills");
		const targetPath = resolve(allowedRoot, name, "SKILL.md");
		if (!isPathInside(allowedRoot, targetPath)) {
			throw new Error(`Target skill path escapes allowed root: ${targetPath}`);
		}
		return { baseRoot, allowedRoot, targetPath };
	}
	const baseRoot = cwd;
	const allowedRoot = join(cwd, ".pi", "extensions");
	const targetPath = resolve(allowedRoot, `${name}.ts`);
	if (!isPathInside(allowedRoot, targetPath)) {
		throw new Error(`Target extension path escapes allowed root: ${targetPath}`);
	}
	return { baseRoot, allowedRoot, targetPath };
}

async function assertSafeTargetPath(baseRoot: string, targetPath: string): Promise<void> {
	const rel = relative(resolve(baseRoot), resolve(targetPath));
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith(sep) || isAbsolute(rel)) {
		throw new Error(`Target path escapes allowed base root: ${targetPath}`);
	}
	await assertNoSymlinkSegments(baseRoot, rel.replaceAll("\\", "/"), "target");
	await assertNoSymlinkEscape(targetPath, baseRoot, "Target path", "allowed root");
}

async function atomicWriteAndVerify(
	baseRoot: string,
	targetPath: string,
	content: string,
	expectedSha256: string,
): Promise<void> {
	await mkdir(baseRoot, { recursive: true });
	await assertSafeTargetPath(baseRoot, targetPath);
	await mkdir(dirname(targetPath), { recursive: true });
	await assertSafeTargetPath(baseRoot, targetPath);
	await writeFileAtomic(targetPath, content);
	const actualSha = sha256Text(await readFile(targetPath, "utf8"));
	if (actualSha !== expectedSha256) {
		throw new Error(`Readback SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`);
	}
}

async function resolveSkillForImport(
	input: StudioImportInput,
	options: StudioImportOptions,
): Promise<ResolvedSkillBundle> {
	const trimmed = input.source.trim();
	if (isAbsolute(trimmed) || input.bundle === true) {
		return resolveSkillBundle(trimmed, {
			fetchImpl: options.fetchImpl,
			lookupImpl: options.lookupImpl,
		});
	}
	const single = await resolveSkillImport(trimmed, options.fetchImpl, options.lookupImpl);
	if (extractSkillRelativeRefs(single.content).length > 0) {
		return resolveSkillBundle(trimmed, {
			fetchImpl: options.fetchImpl,
			lookupImpl: options.lookupImpl,
		});
	}
	const parsed = parseSkillDocument(single.content);
	const contentBuf = Buffer.from(single.content, "utf8");
	const files = [
		{
			relativePath: "SKILL.md",
			content: contentBuf,
			sizeBytes: contentBuf.byteLength,
			sha256: single.sha256,
			isText: true,
		},
	];
	const securityFindings = scanBundleSecurity(files);
	return {
		resolvedSource: single.resolvedSource,
		name: single.name,
		description: parsed.description,
		...(parsed.license ? { license: parsed.license } : {}),
		skillContent: single.content,
		files,
		totalBytes: single.bytes,
		sha256: single.sha256,
		scannedAt: new Date().toISOString(),
		securityFindings,
		scriptsReview: buildScriptsReview(files),
		blocked: hasBlockingSecurityFindings(securityFindings),
	};
}

async function checkApplyGate(
	input: StudioImportInput,
	approval: StudioImportApprovalContext,
	options: StudioImportOptions,
	meta: { resolvedSource: string; name: string; targetPath: string; sha256: string; scriptWarning?: string },
): Promise<string | undefined> {
	const expected = input.expectedSha256?.trim().toLowerCase();
	if (!expected) {
		return "Refused (fail-closed): expectedSha256 is required in apply mode. Run preview first.";
	}
	if (expected !== meta.sha256) {
		return `Refused (fail-closed): content SHA-256 changed (expected ${expected}, actual ${meta.sha256}). Re-run preview.`;
	}
	if (approval.hasUI && approval.confirm) {
		const scriptNotice = meta.scriptWarning ? `\n\nWARNING: ${meta.scriptWarning}` : "";
		const confirmed = await approval.confirm(
			`Import ${input.sourceKind}: ${meta.name}`,
			`Source: ${meta.resolvedSource}\nTarget: ${meta.targetPath}\nSHA-256: ${meta.sha256}${scriptNotice}\n\nWrite this file?`,
		);
		return confirmed ? undefined : "Refused (fail-closed): user declined confirmation dialog.";
	}
	const tokenAllowed =
		typeof options.approveToken === "string" &&
		options.approveToken.length > 0 &&
		input.approvalToken === options.approveToken;
	return tokenAllowed ? undefined : "Refused (fail-closed): interactive UI confirmation is unavailable.";
}

async function runSkillBundleImport(
	input: StudioImportInput,
	approval: StudioImportApprovalContext,
	options: StudioImportOptions,
	cwd: string,
	agentDir: string,
	scope: StudioImportScope,
): Promise<StudioImportDetails> {
	const bundle = await resolveSkillForImport(input, options);
	const { baseRoot, allowedRoot, targetPath } = computeTargetPath("skill", bundle.name, scope, cwd, agentDir);
	const fileList = bundle.files.map((file) => ({
		path: file.relativePath,
		sha256: file.sha256,
		sizeBytes: file.sizeBytes,
	}));
	const base: StudioImportDetails = {
		v: 1,
		mode: input.mode,
		sourceKind: "skill",
		applied: false,
		resolvedSource: bundle.resolvedSource,
		name: bundle.name,
		targetPath,
		sha256: bundle.sha256,
		bytes: bundle.totalBytes,
		...(bundle.commitSha ? { commitSha: bundle.commitSha } : {}),
		files: fileList,
		securityFindings: bundle.securityFindings,
		scriptsReview: bundle.scriptsReview,
	};

	const blockReason = bundle.blocked
		? `Refused (fail-closed): blocking security finding(s) detected (${bundle.securityFindings
				.filter((f) => f.severity === "high" && f.kind !== "script-detected")
				.map((f) => `${f.kind} in ${f.file}`)
				.join(", ")}).`
		: undefined;

	if (input.mode === "preview") {
		return {
			...base,
			...(blockReason ? { reason: blockReason } : {}),
			preview: bundle.skillContent.slice(0, 4000),
		};
	}
	if (blockReason) {
		return { ...base, reason: blockReason };
	}

	const refusal = await checkApplyGate(input, approval, options, {
		resolvedSource: bundle.resolvedSource,
		name: bundle.name,
		targetPath,
		sha256: bundle.sha256,
		scriptWarning: bundle.scriptsReview.warning,
	});
	if (refusal) return { ...base, reason: refusal };

	const lock = buildDroneSourceLock({
		sourceRepo: bundle.sourceRepo,
		sourceUrl: bundle.resolvedSource,
		ref: bundle.ref,
		commitSha: bundle.commitSha,
		scannedAt: bundle.scannedAt,
		hasScripts: bundle.scriptsReview.hasScripts,
		license: bundle.license,
		files: bundle.files,
	});
	const installed = await installSkillBundleAtomic({
		baseRoot,
		skillsRoot: allowedRoot,
		slug: bundle.name,
		files: bundle.files,
		lock,
		overwrite: input.overwrite,
	});
	return { ...base, applied: true, sourceLockPath: installed.sourceLockPath };
}

export async function runStudioImport(
	input: StudioImportInput,
	approval: StudioImportApprovalContext,
	options: StudioImportOptions = {},
): Promise<StudioImportDetails> {
	const cwd = resolve(input.cwd ?? process.cwd());
	const agentDir = resolveAgentDir(options.agentDir);
	const scope: StudioImportScope = input.scope ?? "project";

	if (input.sourceKind === "skill") {
		return runSkillBundleImport(input, approval, options, cwd, agentDir, scope);
	}

	const payload = await buildScriptWrapperImport(input.source, cwd, input.name);
	const { baseRoot, targetPath } = computeTargetPath("script-wrapper", payload.name, scope, cwd, agentDir);
	const base = {
		v: 1 as const,
		mode: input.mode,
		sourceKind: input.sourceKind,
		resolvedSource: payload.resolvedSource,
		name: payload.name,
		targetPath,
		sha256: payload.sha256,
		bytes: payload.bytes,
	};

	if (input.mode === "preview") {
		return { ...base, applied: false, preview: payload.content.slice(0, 4000) };
	}

	const refusal = await checkApplyGate(input, approval, options, {
		resolvedSource: payload.resolvedSource,
		name: payload.name,
		targetPath,
		sha256: payload.sha256,
	});
	if (refusal) return { ...base, applied: false, reason: refusal };

	await atomicWriteAndVerify(baseRoot, targetPath, payload.content, payload.sha256);
	return { ...base, applied: true };
}

export function formatImportSummary(details: StudioImportDetails): string {
	const lines = [
		`Mode: ${details.mode} (${details.sourceKind})`,
		`Status: ${details.applied ? "APPLIED" : details.mode === "preview" ? "PREVIEW_ONLY" : "REFUSED"}`,
		`Name: ${details.name}`,
		`Source: ${details.resolvedSource}`,
		`Target: ${details.targetPath}`,
		`SHA-256: ${details.sha256} (${details.bytes} bytes)`,
	];
	if (details.commitSha) lines.push(`Commit SHA: ${details.commitSha}`);
	if (details.files && details.files.length > 1) lines.push(`Bundle files: ${details.files.length}`);
	if (details.scriptsReview?.hasScripts) {
		lines.push(`Scripts review: ${details.scriptsReview.warning ?? "contains executable scripts"}`);
	}
	if (details.securityFindings && details.securityFindings.length > 0) {
		lines.push(`Security findings: ${details.securityFindings.length}`);
	}
	if (details.sourceLockPath) lines.push(`Source lock: ${details.sourceLockPath}`);
	if (details.reason) lines.push(`Reason: ${details.reason}`);
	if (details.preview) lines.push("", "--- Preview ---", details.preview);
	return lines.join("\n");
}
