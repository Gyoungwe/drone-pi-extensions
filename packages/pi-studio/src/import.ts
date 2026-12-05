import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type {
	StudioImportDetails,
	StudioImportMode,
	StudioImportScope,
	StudioImportSourceKind,
} from "./contracts.js";
import { isPathInside, isValidSlug, resolveAgentDir, sha256Text } from "./frontmatter.js";
import { buildScriptWrapperImport, resolveSkillImport } from "./import-source.js";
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

async function assertNoSymlinkEscape(baseRoot: string, targetPath: string): Promise<void> {
	const realBase = await realpath(baseRoot);
	const rel = relative(resolve(baseRoot), resolve(targetPath));
	if (!rel || rel.startsWith("..") || rel.startsWith(sep)) {
		throw new Error(`Target path escapes allowed base root: ${targetPath}`);
	}
	let cursor = resolve(baseRoot);
	for (const part of rel.split(sep).filter(Boolean)) {
		cursor = join(cursor, part);
		let entryStat: Awaited<ReturnType<typeof lstat>>;
		try {
			entryStat = await lstat(cursor);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (entryStat.isSymbolicLink()) {
			throw new Error(`Refused symlink along target path: ${cursor}`);
		}
		const realCursor = await realpath(cursor);
		if (!isPathInside(realBase, realCursor)) {
			throw new Error(`Target path resolves outside allowed root: ${cursor}`);
		}
	}
}

async function atomicWriteAndVerify(
	baseRoot: string,
	targetPath: string,
	content: string,
	expectedSha256: string,
): Promise<void> {
	await mkdir(baseRoot, { recursive: true });
	await assertNoSymlinkEscape(baseRoot, targetPath);
	const dir = dirname(targetPath);
	await mkdir(dir, { recursive: true });
	await assertNoSymlinkEscape(baseRoot, targetPath);
	const tempPath = join(dir, `.pi-studio-tmp-${randomUUID()}`);
	try {
		await writeFile(tempPath, content, "utf8");
		await rename(tempPath, targetPath);
	} catch (error) {
		await unlink(tempPath).catch(() => undefined);
		throw error;
	}
	const readBack = await readFile(targetPath, "utf8");
	const actualSha = sha256Text(readBack);
	if (actualSha !== expectedSha256) {
		throw new Error(`Readback SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`);
	}
}

async function checkApplyGate(
	input: StudioImportInput,
	approval: StudioImportApprovalContext,
	options: StudioImportOptions,
	meta: { resolvedSource: string; name: string; targetPath: string; sha256: string },
): Promise<string | undefined> {
	const expected = input.expectedSha256?.trim().toLowerCase();
	if (!expected) {
		return "Refused (fail-closed): expectedSha256 is required in apply mode. Run preview first.";
	}
	if (expected !== meta.sha256) {
		return `Refused (fail-closed): content SHA-256 changed (expected ${expected}, actual ${meta.sha256}). Re-run preview.`;
	}
	if (approval.hasUI && approval.confirm) {
		const confirmed = await approval.confirm(
			`Import ${input.sourceKind}: ${meta.name}`,
			`Source: ${meta.resolvedSource}\nTarget: ${meta.targetPath}\nSHA-256: ${meta.sha256}\n\nWrite this file?`,
		);
		return confirmed ? undefined : "Refused (fail-closed): user declined confirmation dialog.";
	}
	const tokenAllowed =
		typeof options.approveToken === "string" &&
		options.approveToken.length > 0 &&
		input.approvalToken === options.approveToken;
	return tokenAllowed ? undefined : "Refused (fail-closed): interactive UI confirmation is unavailable.";
}

export async function runStudioImport(
	input: StudioImportInput,
	approval: StudioImportApprovalContext,
	options: StudioImportOptions = {},
): Promise<StudioImportDetails> {
	const cwd = resolve(input.cwd ?? process.cwd());
	const agentDir = resolveAgentDir(options.agentDir);
	const scope: StudioImportScope = input.scope ?? "project";

	const payload =
		input.sourceKind === "skill"
			? await resolveSkillImport(input.source, options.fetchImpl, options.lookupImpl)
			: await buildScriptWrapperImport(input.source, cwd, input.name);

	const { baseRoot, targetPath } = computeTargetPath(input.sourceKind, payload.name, scope, cwd, agentDir);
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
	if (refusal) {
		return { ...base, applied: false, reason: refusal };
	}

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
	if (details.reason) lines.push(`Reason: ${details.reason}`);
	if (details.preview) lines.push("", "--- Preview ---", details.preview);
	return lines.join("\n");
}
