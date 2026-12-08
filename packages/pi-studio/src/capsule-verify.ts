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

function isIsoTimestamp(value: unknown): value is string {
	return (
		typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
	);
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.filter((key) => record[key] !== undefined)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
		.join(",")}}`;
}

function verifyBlobBase64(encoded: unknown, expectedHash: string, expectedBytes?: number): boolean {
	if (typeof encoded !== "string" || encoded.length > MAX_CAPSULE_BYTES * 2) return false;
	const decoded = Buffer.from(encoded, "base64");
	if (decoded.toString("base64") !== encoded) return false;
	if (expectedBytes !== undefined && decoded.length !== expectedBytes) return false;
	return sha256Text(decoded) === expectedHash;
}

function isValidPrivateCapsule(parsed: Record<string, unknown>): boolean {
	if (parsed.version !== 1 || !isPlainObject(parsed.checkpoint) || !isPlainObject(parsed.blobs)) return false;
	const cp = parsed.checkpoint;
	if (
		cp.schemaVersion !== 1 ||
		typeof cp.id !== "string" ||
		!SHA256_HEX_RE.test(cp.id) ||
		!isIsoTimestamp(cp.createdAt) ||
		!isPlainObject(cp.analysis) ||
		cp.analysis.version !== 1 ||
		typeof cp.analysis.id !== "string" ||
		!cp.analysis.id.trim() ||
		!Array.isArray(cp.files) ||
		cp.files.length === 0
	) {
		return false;
	}
	const expected = new Map<string, number>();
	for (const entry of cp.files) {
		if (!isPlainObject(entry) || !isPlainObject(entry.artifact)) return false;
		const { sha256, bytes } = entry.artifact;
		if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) return false;
		if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return false;
		expected.set(sha256, bytes);
	}
	const blobs = parsed.blobs;
	for (const [hash, encoded] of Object.entries(blobs)) {
		const size = expected.get(hash);
		if (size === undefined || !verifyBlobBase64(encoded, hash, size)) return false;
	}
	for (const hash of expected.keys()) {
		if (!Object.hasOwn(blobs, hash)) return false;
	}
	return true;
}

function isValidAttestationCapsule(parsed: Record<string, unknown>): boolean {
	if (
		parsed.schemaVersion !== 1 ||
		(parsed.audience !== "public" && parsed.audience !== "restricted") ||
		typeof parsed.checkpointId !== "string" ||
		!SHA256_HEX_RE.test(parsed.checkpointId) ||
		!isIsoTimestamp(parsed.createdAt) ||
		!isIsoTimestamp(parsed.exportedAt) ||
		!Array.isArray(parsed.files) ||
		parsed.files.length === 0 ||
		!isPlainObject(parsed.blobs) ||
		typeof parsed.digest !== "string" ||
		!SHA256_HEX_RE.test(parsed.digest)
	) {
		return false;
	}
	const included = new Set<string>();
	for (const entry of parsed.files) {
		if (!isPlainObject(entry) || typeof entry.sha256 !== "string" || !SHA256_HEX_RE.test(entry.sha256))
			return false;
		if (typeof entry.included !== "boolean") return false;
		if (entry.included) included.add(entry.sha256);
	}
	for (const [hash, encoded] of Object.entries(parsed.blobs)) {
		if (!included.has(hash) || !verifyBlobBase64(encoded, hash)) return false;
	}
	for (const hash of included) {
		if (!Object.hasOwn(parsed.blobs, hash)) return false;
	}
	const { digest, ...body } = parsed;
	return sha256Text(stableJson(body)) === digest;
}

/** Validate that parsed JSON matches a pi-evidence capsule or attestation structure. */
export function isValidEvidenceCapsulePayload(parsed: unknown): boolean {
	if (!isPlainObject(parsed)) return false;
	if (parsed.format === "drone-evidence-capsule") return isValidPrivateCapsule(parsed);
	if (parsed.format === "drone-evidence-attestation") return isValidAttestationCapsule(parsed);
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
		if (rawPath.includes("\0")) {
			throw new Error("studio_distill_skill rejected: capsulePath must not contain NUL bytes");
		}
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
