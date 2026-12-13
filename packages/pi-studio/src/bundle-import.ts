import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fetchGitHubSkillBundle, parseGitHubSkillSpec } from "./bundle-github.js";
import {
	assertSafeBundleRelativePath,
	assertUniqueBundlePaths,
	buildScriptsReview,
	hasBlockingSecurityFindings,
	isAllowedSkillBundlePath,
	MAX_BUNDLE_DEPTH,
	type ScriptsReview,
	type SecurityFinding,
	scanBundleSecurity,
} from "./content-scan.js";
import { isPathInside, isValidSlug, parseSkillDocument, sha256Text } from "./frontmatter.js";
import {
	assertNoLocalSymlinkAncestors,
	MAX_IMPORT_BYTES,
	readLocalRegularFileNoFollow,
	resolveSkillImport,
} from "./import-source.js";
import { computeBundleDigest } from "./source-lock.js";
import type { DnsLookupFn } from "./url-guard.js";

export const MAX_BUNDLE_FILES = 64;
export const MAX_BUNDLE_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_BUNDLE_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_BUNDLE_WALK_ENTRIES = 512;
const RECOVERABLE_GITHUB_API_ERROR_RE =
	/^(?:HTTP (?:403|404|429|5\d\d)\b|Skill directory not found\b|Invalid GitHub tree response\b)/u;

export interface SkillBundleFile {
	relativePath: string;
	content: Buffer;
	sizeBytes: number;
	sha256: string;
	isText: boolean;
}

export interface ResolvedSkillBundle {
	resolvedSource: string;
	sourceRepo?: string;
	subdirPath?: string;
	ref?: string;
	commitSha?: string;
	name: string;
	description: string;
	license?: string;
	skillContent: string;
	files: SkillBundleFile[];
	totalBytes: number;
	sha256: string;
	scannedAt: string;
	securityFindings: SecurityFinding[];
	scriptsReview: ScriptsReview;
	blocked: boolean;
}

export interface ResolveSkillBundleOptions {
	fetchImpl?: typeof fetch;
	lookupImpl?: DnsLookupFn;
	allowSingleFileFallback?: boolean;
}

const TEXT_EXTENSIONS = new Set(
	".md,.markdown,.mdx,.txt,.rst,.tex,.org,.json,.jsonc,.yaml,.yml,.toml,.ini,.cfg,.conf,.env,.csv,.tsv,.py,.r,.sh,.bash,.zsh,.fish,.ksh,.js,.mjs,.cjs,.ts,.mts,.cts,.rb,.pl,.ps1,.bat,.cmd,.html,.xml,.svg,.css,.sql".split(
		",",
	),
);

function isLikelyTextFile(relativePath: string, content: Buffer): boolean {
	const upperBase = basename(relativePath).toUpperCase();
	if (upperBase === "SKILL.MD" || upperBase === "LICENSE" || upperBase.startsWith("LICENSE.")) return true;
	if (TEXT_EXTENSIONS.has(extname(relativePath).toLowerCase())) return true;
	const sampleLen = Math.min(content.byteLength, 512);
	for (let i = 0; i < sampleLen; i += 1) {
		if (content[i] === 0) return false;
	}
	return true;
}

async function walkLocalBundleDir(
	realRoot: string,
	currentDir: string,
	relPrefix: string,
	depth: number,
	acc: { files: SkillBundleFile[]; totalBytes: number; visitedEntries: number },
): Promise<void> {
	if (depth > MAX_BUNDLE_DEPTH) {
		throw new Error(`Skill bundle exceeds maximum directory depth (${MAX_BUNDLE_DEPTH}): ${relPrefix}`);
	}
	for (const entryName of (await readdir(currentDir)).sort()) {
		const lowerEntry = entryName.toLowerCase();
		if (lowerEntry === ".git" || lowerEntry === ".drone-source.json") continue;
		acc.visitedEntries += 1;
		if (acc.visitedEntries > MAX_BUNDLE_WALK_ENTRIES) {
			throw new Error(`Skill bundle exceeds maximum inspected entries (${MAX_BUNDLE_WALK_ENTRIES}).`);
		}
		const fullPath = join(currentDir, entryName);
		const entryStat = await lstat(fullPath);
		const relPath = relPrefix ? `${relPrefix}/${entryName}` : entryName;
		if (entryStat.isSymbolicLink()) {
			throw new Error(`Refused symlink inside local skill bundle: ${relPath}`);
		}
		if (entryStat.isDirectory()) {
			if (depth === 1 && !["references", "assets", "scripts"].includes(entryName)) continue;
			assertSafeBundleRelativePath(relPath);
			if (!isPathInside(realRoot, await realpath(fullPath))) {
				throw new Error(`Directory escapes local skill bundle root: ${relPath}`);
			}
			await walkLocalBundleDir(realRoot, fullPath, relPath, depth + 1, acc);
			continue;
		}
		if (!entryStat.isFile()) continue;
		if (depth > 1) assertSafeBundleRelativePath(relPath);
		if (!isAllowedSkillBundlePath(relPath)) continue;
		if (acc.files.length >= MAX_BUNDLE_FILES) {
			throw new Error(`Skill bundle exceeds maximum file count (${MAX_BUNDLE_FILES}).`);
		}
		if (entryStat.size > MAX_BUNDLE_FILE_BYTES) {
			throw new Error(`File ${relPath} exceeds max file size (${MAX_BUNDLE_FILE_BYTES} bytes).`);
		}
		const remaining = MAX_BUNDLE_TOTAL_BYTES - acc.totalBytes;
		if (entryStat.size > remaining) {
			throw new Error(`Skill bundle exceeds max total size (${MAX_BUNDLE_TOTAL_BYTES} bytes).`);
		}
		const content = await readLocalRegularFileNoFollow(fullPath, Math.min(MAX_BUNDLE_FILE_BYTES, remaining));
		acc.totalBytes += content.byteLength;
		if (acc.totalBytes > MAX_BUNDLE_TOTAL_BYTES) {
			throw new Error(`Skill bundle exceeds max total size (${MAX_BUNDLE_TOTAL_BYTES} bytes).`);
		}
		acc.files.push({
			relativePath: relPath,
			content,
			sizeBytes: content.byteLength,
			sha256: sha256Text(content),
			isText: isLikelyTextFile(relPath, content),
		});
	}
}

function finalizeBundle(params: {
	resolvedSource: string;
	sourceRepo?: string;
	subdirPath?: string;
	ref?: string;
	commitSha?: string;
	files: SkillBundleFile[];
}): ResolvedSkillBundle {
	assertUniqueBundlePaths(params.files.map((file) => file.relativePath));
	const sortedFiles = [...params.files].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
	const skillFile = sortedFiles.find((file) => file.relativePath === "SKILL.md");
	if (!skillFile) throw new Error("Invalid skill bundle: missing required SKILL.md at bundle root.");
	const skillContent = skillFile.content.toString("utf8");
	const parsed = parseSkillDocument(skillContent);
	if (!parsed.hasFrontmatter || !parsed.name || !parsed.description) {
		throw new Error("Invalid SKILL.md: YAML frontmatter must include non-empty name and description.");
	}
	if (!isValidSlug(parsed.name)) {
		throw new Error(`Invalid skill name "${parsed.name}": must match [a-z0-9][a-z0-9._-]* without "..".`);
	}
	const securityFindings = scanBundleSecurity(sortedFiles);
	const scriptsReview = buildScriptsReview(sortedFiles);
	const totalBytes = sortedFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
	return {
		resolvedSource: params.resolvedSource,
		...(params.sourceRepo ? { sourceRepo: params.sourceRepo } : {}),
		...(params.subdirPath ? { subdirPath: params.subdirPath } : {}),
		...(params.ref ? { ref: params.ref } : {}),
		...(params.commitSha ? { commitSha: params.commitSha } : {}),
		name: parsed.name,
		description: parsed.description,
		...(parsed.license ? { license: parsed.license } : {}),
		skillContent,
		files: sortedFiles,
		totalBytes,
		sha256: computeBundleDigest(sortedFiles),
		scannedAt: new Date().toISOString(),
		securityFindings,
		scriptsReview,
		blocked: hasBlockingSecurityFindings(securityFindings),
	};
}

export async function loadLocalSkillBundle(sourcePath: string): Promise<ResolvedSkillBundle> {
	const trimmed = sourcePath.trim();
	const safeSource = assertNoLocalSymlinkAncestors(trimmed);
	const targetStat = await lstat(safeSource);
	if (targetStat.isSymbolicLink()) {
		throw new Error(`Refused symlink as local skill bundle source: ${trimmed}`);
	}
	if (!targetStat.isDirectory() && basename(safeSource) !== "SKILL.md") {
		throw new Error(`Invalid local skill bundle source (expected directory or SKILL.md): ${trimmed}`);
	}
	const rootDir = targetStat.isDirectory() ? safeSource : resolve(dirname(safeSource));
	assertNoLocalSymlinkAncestors(rootDir);
	const rootStat = await lstat(rootDir);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new Error(`Invalid local skill bundle directory: ${rootDir}`);
	}
	const acc = { files: [] as SkillBundleFile[], totalBytes: 0, visitedEntries: 0 };
	await walkLocalBundleDir(await realpath(rootDir), rootDir, "", 1, acc);
	return finalizeBundle({ resolvedSource: join(rootDir, "SKILL.md"), files: acc.files });
}

export async function resolveSkillBundle(
	source: string,
	options: ResolveSkillBundleOptions = {},
): Promise<ResolvedSkillBundle> {
	const trimmed = source.trim();
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	if (isAbsolute(trimmed)) return loadLocalSkillBundle(trimmed);
	const ghSpec = parseGitHubSkillSpec(trimmed);
	if (ghSpec) {
		try {
			const fetched = await fetchGitHubSkillBundle(
				ghSpec,
				{
					maxFiles: MAX_BUNDLE_FILES,
					maxFileBytes: MAX_BUNDLE_FILE_BYTES,
					maxTotalBytes: MAX_BUNDLE_TOTAL_BYTES,
				},
				fetchImpl,
				options.lookupImpl,
			);
			return finalizeBundle({
				...fetched,
				files: fetched.files.map((file) => ({
					...file,
					isText: isLikelyTextFile(file.relativePath, file.content),
				})),
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (options.allowSingleFileFallback === false || !RECOVERABLE_GITHUB_API_ERROR_RE.test(msg)) {
				throw error;
			}
		}
	}
	const single = await resolveSkillImport(trimmed, fetchImpl, options.lookupImpl);
	const content = Buffer.from(single.content, "utf8");
	if (content.byteLength > MAX_IMPORT_BYTES) {
		throw new Error(`Remote file exceeds ${MAX_IMPORT_BYTES} byte limit`);
	}
	return finalizeBundle({
		resolvedSource: single.resolvedSource,
		...(ghSpec ? { sourceRepo: `${ghSpec.owner}/${ghSpec.repo}`, ref: ghSpec.ref } : {}),
		files: [
			{
				relativePath: "SKILL.md",
				content,
				sizeBytes: content.byteLength,
				sha256: single.sha256,
				isText: true,
			},
		],
	});
}
