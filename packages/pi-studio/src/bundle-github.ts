import {
	assertSafeBundleRelativePath,
	assertUniqueBundlePaths,
	hasControlChars,
	isAllowedSkillBundlePath,
} from "./content-scan.js";
import { sha256Text } from "./frontmatter.js";
import { rawUrlPathHasUnsafeSegment } from "./import-source.js";
import {
	assertSafeHttpsUrl,
	type DnsLookupFn,
	fetchSafeHttpsBuffer,
	fetchSafeHttpsText,
} from "./url-guard.js";

export interface GitHubSkillSpec {
	owner: string;
	repo: string;
	ref: string;
	subdirCandidates: string[];
}

export interface GitHubTreeEntry {
	path?: string;
	type?: string;
	mode?: string;
	size?: number;
}

export interface FetchedGitHubBundle {
	resolvedSource: string;
	sourceRepo: string;
	subdirPath: string;
	ref: string;
	commitSha?: string;
	files: Array<{
		relativePath: string;
		content: Buffer;
		sizeBytes: number;
		sha256: string;
	}>;
}

const SAFE_REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/u;
const SHORTHAND_RE = /^([^/\s@]+)\/([^/\s@]+)@([^\s@]+)$/u;
const HEX_SHA_RE = /^[0-9a-f]{40}$/iu;
const ALLOWED_TOP_DIR_PREFIX_RE = /^(?:references|assets|scripts)\//iu;

function isSafeRepoSegment(segment: string): boolean {
	return SAFE_REPO_SEGMENT_RE.test(segment) && segment !== "." && segment !== ".." && !segment.includes("..");
}

function isSafeGitRef(ref: string): boolean {
	if (!ref || ref.length > 128 || ref === "." || ref === ".." || ref.includes("..")) return false;
	if (
		ref.startsWith("-") ||
		ref.startsWith("/") ||
		ref.endsWith("/") ||
		ref.endsWith(".") ||
		ref.includes("//")
	)
		return false;
	if (hasControlChars(ref) || /[\s\\?#~^:*[\]]|@\{/u.test(ref)) return false;
	return true;
}

export function parseGitHubSkillSpec(source: string): GitHubSkillSpec | undefined {
	const trimmed = source.trim();
	const shorthand = SHORTHAND_RE.exec(trimmed);
	if (shorthand) {
		const [, owner, rawRepo, rawSkill] = shorthand;
		const repo = rawRepo?.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
		if (!owner || !repo || !isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) {
			throw new Error(`Unsafe skill shorthand repository: ${trimmed}`);
		}
		const cleanSkill = assertSafeBundleRelativePath(rawSkill ?? "");
		return { owner, repo, ref: "HEAD", subdirCandidates: [`skills/${cleanSkill}`, cleanSkill] };
	}
	if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)) return undefined;
	const parsed = assertSafeHttpsUrl(trimmed);
	if (rawUrlPathHasUnsafeSegment(trimmed)) {
		throw new Error(`Unsafe path segment in skill URL: ${trimmed}`);
	}
	if (parsed.hostname.toLowerCase() !== "github.com") return undefined;
	const parts = parsed.pathname
		.split("/")
		.filter(Boolean)
		.map((part) => {
			try {
				return decodeURIComponent(part);
			} catch {
				throw new Error(`Malformed percent-encoding in GitHub URL: ${trimmed}`);
			}
		});
	const [owner, rawRepo, mode, ref, ...rest] = parts;
	if ((mode !== "tree" && mode !== "blob") || !owner || !rawRepo || !ref || rest.length === 0)
		return undefined;
	const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
	if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(repo) || !isSafeGitRef(ref)) {
		throw new Error(`Unsafe GitHub repository or ref segment: ${trimmed}`);
	}
	const subdirParts = mode === "blob" && rest.at(-1) === "SKILL.md" ? rest.slice(0, -1) : rest;
	if (subdirParts.length === 0) return undefined;
	return { owner, repo, ref, subdirCandidates: [assertSafeBundleRelativePath(subdirParts.join("/"))] };
}

async function resolveGitHubCommitSha(
	owner: string,
	repo: string,
	ref: string,
	fetchImpl: typeof fetch,
	lookupImpl?: DnsLookupFn,
): Promise<string | undefined> {
	if (HEX_SHA_RE.test(ref)) return ref.toLowerCase();
	const url = `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`;
	try {
		const { text } = await fetchSafeHttpsText(url, 512 * 1024, fetchImpl, lookupImpl);
		const parsed = JSON.parse(text) as { sha?: unknown };
		return typeof parsed.sha === "string" && HEX_SHA_RE.test(parsed.sha)
			? parsed.sha.toLowerCase()
			: undefined;
	} catch {
		return undefined;
	}
}

function selectGitHubTreeEntries(
	tree: readonly GitHubTreeEntry[],
	subdir: string,
	limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number },
) {
	const prefix = `${subdir}/`;
	const selected: Array<{ fullPath: string; relPath: string }> = [];
	let declaredTotal = 0;
	for (const entry of tree) {
		if (!entry.path?.startsWith(prefix)) continue;
		const relPath = entry.path.slice(prefix.length);
		if (entry.mode === "120000") throw new Error(`Refused symlink entry in remote skill bundle: ${relPath}`);
		if (entry.type !== "blob") continue;
		if (
			relPath.includes("..") ||
			relPath.includes("\\") ||
			hasControlChars(relPath) ||
			ALLOWED_TOP_DIR_PREFIX_RE.test(relPath)
		) {
			assertSafeBundleRelativePath(relPath);
		}
		if (!isAllowedSkillBundlePath(relPath)) continue;
		if (selected.length >= limits.maxFiles) {
			throw new Error(`Remote skill bundle exceeds maximum file count (${limits.maxFiles}).`);
		}
		if (typeof entry.size === "number" && entry.size > limits.maxFileBytes) {
			throw new Error(`Remote file ${relPath} exceeds max file size (${limits.maxFileBytes} bytes).`);
		}
		declaredTotal += typeof entry.size === "number" ? entry.size : 0;
		if (declaredTotal > limits.maxTotalBytes) {
			throw new Error(`Remote skill bundle exceeds max total size (${limits.maxTotalBytes} bytes).`);
		}
		selected.push({ fullPath: entry.path, relPath });
	}
	assertUniqueBundlePaths(selected.map((item) => item.relPath));
	return selected;
}

export async function fetchGitHubSkillBundle(
	spec: GitHubSkillSpec,
	limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number },
	fetchImpl: typeof fetch,
	lookupImpl?: DnsLookupFn,
): Promise<FetchedGitHubBundle> {
	const commitSha = await resolveGitHubCommitSha(spec.owner, spec.repo, spec.ref, fetchImpl, lookupImpl);
	const pinnedRef = commitSha ?? spec.ref;
	const treeUrl = `https://api.github.com/repos/${spec.owner}/${spec.repo}/git/trees/${encodeURIComponent(pinnedRef)}?recursive=1`;
	const { text } = await fetchSafeHttpsText(treeUrl, 4 * 1024 * 1024, fetchImpl, lookupImpl);
	const treePayload = JSON.parse(text) as { tree?: GitHubTreeEntry[]; truncated?: boolean };
	if (!Array.isArray(treePayload.tree)) {
		throw new Error(`Invalid GitHub tree response for ${spec.owner}/${spec.repo}@${pinnedRef}`);
	}
	if (treePayload.truncated === true) {
		throw new Error(`Refused truncated GitHub tree response for ${spec.owner}/${spec.repo}@${pinnedRef}`);
	}
	const matchedSubdir = spec.subdirCandidates.find((candidate) =>
		treePayload.tree?.some((entry) => entry.type === "blob" && entry.path === `${candidate}/SKILL.md`),
	);
	if (!matchedSubdir) throw new Error(`Skill directory not found in ${spec.owner}/${spec.repo}@${pinnedRef}`);

	const selected = selectGitHubTreeEntries(treePayload.tree, matchedSubdir, limits);
	const files: FetchedGitHubBundle["files"] = [];
	let actualTotal = 0;
	for (const item of selected) {
		const encodedPath = item.fullPath.split("/").map(encodeURIComponent).join("/");
		const rawUrl = `https://raw.githubusercontent.com/${spec.owner}/${spec.repo}/${encodeURIComponent(pinnedRef)}/${encodedPath}`;
		const remaining = limits.maxTotalBytes - actualTotal;
		const perRequestLimit = Math.min(limits.maxFileBytes, remaining);
		let buffer: Buffer;
		try {
			({ buffer } = await fetchSafeHttpsBuffer(rawUrl, perRequestLimit, fetchImpl, lookupImpl));
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (perRequestLimit < limits.maxFileBytes && /exceeds \d+ byte limit/u.test(msg)) {
				throw new Error(`Remote skill bundle exceeds max total size (${limits.maxTotalBytes} bytes).`);
			}
			throw error;
		}
		actualTotal += buffer.byteLength;
		if (actualTotal > limits.maxTotalBytes) {
			throw new Error(`Remote skill bundle exceeds max total size (${limits.maxTotalBytes} bytes).`);
		}
		files.push({
			relativePath: item.relPath,
			content: buffer,
			sizeBytes: buffer.byteLength,
			sha256: sha256Text(buffer),
		});
	}
	const encodedSubdir = matchedSubdir.split("/").map(encodeURIComponent).join("/");
	return {
		resolvedSource: `https://raw.githubusercontent.com/${spec.owner}/${spec.repo}/${encodeURIComponent(pinnedRef)}/${encodedSubdir}/SKILL.md`,
		sourceRepo: `${spec.owner}/${spec.repo}`,
		subdirPath: matchedSubdir,
		ref: spec.ref,
		commitSha,
		files,
	};
}
