import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPathInside, sha256Text } from "./frontmatter.js";

export const EVIDENCE_CAPSULE_FILENAME = "evidence-capsule.json";
const MAX_CAPSULE_BYTES = 64 * 1024 * 1024;
const MAX_SCAN_DEPTH = 4;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".venv", "venv"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Validate that parsed JSON matches a pi-evidence capsule or attestation structure. */
export function isValidEvidenceCapsulePayload(parsed: unknown): boolean {
	if (!isPlainObject(parsed)) return false;
	if (parsed.format === "drone-evidence-capsule") {
		return parsed.version === 1 && isPlainObject(parsed.checkpoint) && isPlainObject(parsed.blobs);
	}
	if (parsed.format === "drone-evidence-attestation") {
		return (
			parsed.schemaVersion === 1 &&
			Array.isArray(parsed.files) &&
			isPlainObject(parsed.blobs) &&
			typeof parsed.digest === "string" &&
			SHA256_HEX_RE.test(parsed.digest)
		);
	}
	return false;
}

async function assertNoSymlinkSegments(canonicalRoot: string, candidatePath: string): Promise<string> {
	if (!isPathInside(canonicalRoot, candidatePath)) {
		throw new Error(
			`studio_distill_skill rejected: capsulePath escapes workspace boundary (${candidatePath})`,
		);
	}
	const rel = relative(canonicalRoot, candidatePath);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(
			`studio_distill_skill rejected: capsulePath escapes workspace boundary (${candidatePath})`,
		);
	}
	let cursor = canonicalRoot;
	for (const segment of rel.split(sep).filter(Boolean)) {
		cursor = join(cursor, segment);
		const info = await lstat(cursor).catch(() => undefined);
		if (!info) {
			throw new Error(`studio_distill_skill rejected: evidence capsule file not found (${candidatePath})`);
		}
		if (info.isSymbolicLink()) {
			throw new Error(
				`studio_distill_skill rejected: refusing to read evidence capsule through symlink (${cursor})`,
			);
		}
	}
	const real = await realpath(candidatePath);
	if (!isPathInside(canonicalRoot, real)) {
		throw new Error(`studio_distill_skill rejected: evidence capsule resolves outside workspace (${real})`);
	}
	return real;
}

async function verifyCapsuleFile(
	canonicalRoot: string,
	candidatePath: string,
	expectedSha256: string,
): Promise<string> {
	const realPath = await assertNoSymlinkSegments(canonicalRoot, candidatePath);
	const info = await lstat(realPath);
	if (!info.isFile()) {
		throw new Error(`studio_distill_skill rejected: capsulePath is not a file (${realPath})`);
	}
	if (info.size === 0 || info.size > MAX_CAPSULE_BYTES) {
		throw new Error(
			`studio_distill_skill rejected: evidence capsule file size (${info.size} bytes) is out of bounds`,
		);
	}
	const raw = await readFile(realPath, "utf8");
	const actualSha256 = sha256Text(raw);
	if (actualSha256 !== expectedSha256) {
		throw new Error(
			`studio_distill_skill rejected: evidence capsule SHA-256 mismatch (expected ${expectedSha256}, got ${actualSha256})`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`studio_distill_skill rejected: evidence capsule is not valid JSON (${realPath})`);
	}
	if (!isValidEvidenceCapsulePayload(parsed)) {
		throw new Error(
			`studio_distill_skill rejected: evidence capsule file has invalid pi-evidence structure (${realPath})`,
		);
	}
	return realPath;
}

async function scanForMatchingCapsule(
	canonicalRoot: string,
	dir: string,
	expectedSha256: string,
	depth = 0,
): Promise<string | undefined> {
	if (depth > MAX_SCAN_DEPTH) return undefined;
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(entry.name)) continue;
			const found = await scanForMatchingCapsule(canonicalRoot, fullPath, expectedSha256, depth + 1);
			if (found) return found;
		} else if (entry.isFile() && entry.name === EVIDENCE_CAPSULE_FILENAME) {
			const verified = await verifyCapsuleFile(canonicalRoot, fullPath, expectedSha256).catch(
				() => undefined,
			);
			if (verified) return verified;
		}
	}
	return undefined;
}

/**
 * Verify that a real pi-evidence capsule matching `capsuleSha256` exists on disk inside `workspaceRoot`.
 * Enforces path containment and symlink rejection.
 */
export async function verifyEvidenceCapsuleOnDisk(options: {
	readonly workspaceRoot: string;
	readonly capsuleSha256: string;
	readonly capsulePath?: string;
}): Promise<string> {
	const canonicalRoot = await realpath(resolve(options.workspaceRoot));
	const expectedSha256 = options.capsuleSha256.trim();
	if (options.capsulePath !== undefined && options.capsulePath.trim().length > 0) {
		const rawPath = options.capsulePath.trim();
		const candidate = resolve(canonicalRoot, rawPath);
		return verifyCapsuleFile(canonicalRoot, candidate, expectedSha256);
	}
	const found = await scanForMatchingCapsule(canonicalRoot, canonicalRoot, expectedSha256);
	if (!found) {
		throw new Error(
			`studio_distill_skill rejected: verified pi-evidence capsule (${expectedSha256}) not found on disk in workspace`,
		);
	}
	return found;
}
