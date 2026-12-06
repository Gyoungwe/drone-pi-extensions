import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { asRecord, readBoundedText } from "@gyoungwe/node-runtime/json-guard";
import {
	assertNoSymlinkEscape,
	isPathWithin,
	resolveTrustedDir,
	resolveTrustedPath,
} from "@gyoungwe/node-runtime/path-safety";
import {
	EVIDENCE_CAPSULE_LIMIT,
	type EvidenceAccessLevel,
	type EvidenceArtifact,
	type EvidenceArtifactManifest,
	type EvidenceArtifactRole,
	isSafeEvidencePath,
} from "./artifacts.js";
import { type EvidenceCapsule, serializeCapsule } from "./capsule.js";
import type { EvidenceCheckpoint } from "./checkpoints.js";
import { canonicalJson, sha256Hex } from "./digest.js";

export const EVIDENCE_MANIFEST_FILENAME = "evidence-manifest.json";
export const EVIDENCE_CHECKPOINT_FILENAME = "evidence-checkpoint.json";
export const EVIDENCE_CAPSULE_FILENAME = "evidence-capsule.json";
export const EVIDENCE_EXECUTION_RECEIPT_FILENAME = "evidence-execution-receipt.json";

const MAX_PLAN_JSON_BYTES = 8 * 1024 * 1024;
const VALID_ROLES = new Set<EvidenceArtifactRole>(["input", "output", "code", "environment", "review"]);

function parseRole(value: unknown): EvidenceArtifactRole {
	if (value === undefined) return "output";
	if (typeof value !== "string" || !VALID_ROLES.has(value as EvidenceArtifactRole))
		throw new Error("output role must be input, output, code, environment, or review");
	return value as EvidenceArtifactRole;
}

export async function resolveTrustedRunDir(trustedCwd: string, rawRunDir: string): Promise<string> {
	const candidate = await resolveTrustedPath(trustedCwd, rawRunDir, "runDir", "trusted working directory");
	await mkdir(candidate, { recursive: true });
	return resolveTrustedDir(trustedCwd, candidate, "runDir", "trusted working directory");
}

export async function resolveTrustedFile(
	rawPath: string,
	trustedCwd: string,
	trustedRunDir: string,
): Promise<{ readonly realPath: string; readonly evidencePath: string; readonly size: number }> {
	if (!rawPath || rawPath.includes("\u0000")) throw new Error("Output path must be a non-empty string");
	const candidates = isAbsolute(rawPath)
		? [rawPath]
		: [resolve(trustedRunDir, rawPath), resolve(trustedCwd, rawPath)];
	let realPath: string | undefined;
	let escaped = false;
	for (const candidate of candidates) {
		if (!isPathWithin(candidate, trustedRunDir) && !isPathWithin(candidate, trustedCwd)) {
			escaped = true;
			continue;
		}
		try {
			realPath = await realpath(candidate);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			try {
				await assertNoSymlinkEscape(candidate, trustedCwd, rawPath, "trusted working directory");
			} catch {
				throw new Error(`Output path escapes trusted workspace or run directory: ${rawPath}`);
			}
		}
	}
	if (!realPath) {
		if (escaped) throw new Error(`Output path escapes trusted workspace or run directory: ${rawPath}`);
		throw new Error(`Output file does not exist: ${rawPath}`);
	}
	if (!isPathWithin(realPath, trustedRunDir) && !isPathWithin(realPath, trustedCwd))
		throw new Error(`Output path escapes trusted workspace or run directory: ${rawPath}`);
	const info = await stat(realPath);
	if (!info.isFile()) throw new Error(`Output path must be a regular file: ${rawPath}`);
	const rel = isPathWithin(realPath, trustedRunDir)
		? relative(trustedRunDir, realPath)
		: relative(trustedCwd, realPath);
	const evidencePath = rel.split(sep).join("/");
	if (!isSafeEvidencePath(evidencePath))
		throw new Error(`Output path is not a safe portable evidence path: ${evidencePath}`);
	return { realPath, evidencePath, size: info.size };
}

async function readCappedJsonFile(realPath: string, size: number, label: string): Promise<unknown> {
	if (size > MAX_PLAN_JSON_BYTES)
		throw new Error(`${label} exceeds maximum allowed size (${MAX_PLAN_JSON_BYTES} bytes)`);
	try {
		return JSON.parse(await readFile(realPath, "utf8")) as unknown;
	} catch {
		throw new Error(`${label} contains invalid JSON`);
	}
}

export async function readTrustedPlanJson(
	trustedCwd: string,
	trustedRunDir: string,
	rawPath: string,
	optional: boolean,
): Promise<unknown> {
	if (!optional) {
		const { realPath, size } = await resolveTrustedFile(rawPath, trustedCwd, trustedRunDir);
		return readCappedJsonFile(realPath, size, "frozenPlanPath");
	}
	const candidate = resolve(trustedRunDir, rawPath);
	await assertNoSymlinkEscape(candidate, trustedCwd, rawPath, "trusted working directory");
	let realPath: string;
	try {
		realPath = await realpath(candidate);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	if (!isPathWithin(realPath, trustedCwd))
		throw new Error(`Analysis plan escapes trusted working directory: ${rawPath}`);
	const info = await stat(realPath);
	if (!info.isFile()) throw new Error(`Analysis plan must be a regular file: ${rawPath}`);
	return readCappedJsonFile(realPath, info.size, `Analysis plan (${rawPath})`);
}

export async function writeExecutionReceiptFile(
	trustedRunDir: string,
	receipt: Readonly<Record<string, unknown>>,
): Promise<string> {
	const receiptPath = join(trustedRunDir, EVIDENCE_EXECUTION_RECEIPT_FILENAME);
	await writeFileAtomic(receiptPath, canonicalJson(receipt));
	return receiptPath;
}

async function readArtifactEntry(
	analysisId: string,
	realPath: string,
	evidencePath: string,
	role: EvidenceArtifactRole,
	disclosure: EvidenceAccessLevel,
	jobId: string | undefined,
): Promise<{ readonly entry: EvidenceArtifact; readonly base64: string }> {
	const bytes = await readFile(realPath);
	const digest = sha256Hex(bytes);
	const entry: EvidenceArtifact = {
		artifactId: `artifact-${sha256Hex(`${analysisId}:${evidencePath}`).slice(0, 16)}`,
		versionId: `ver-${sha256Hex(`${analysisId}:${evidencePath}:${digest}`).slice(0, 16)}`,
		path: evidencePath,
		sha256: digest,
		bytes: bytes.byteLength,
		role,
		accessLevel: disclosure,
		parentVersionIds: [],
		...(jobId ? { producedByJobId: jobId } : {}),
	};
	return { entry, base64: bytes.toString("base64") };
}

export async function collectArtifacts(
	analysisId: string,
	rawOutputs: readonly unknown[],
	disclosure: EvidenceAccessLevel,
	jobId: string | undefined,
	trustedCwd: string,
	trustedRunDir: string,
	executionReceiptPath?: string,
): Promise<{
	readonly entries: readonly EvidenceArtifact[];
	readonly blobs: Readonly<Record<string, string>>;
	readonly totalBytes: number;
}> {
	const entries: EvidenceArtifact[] = [];
	const blobs: Record<string, string> = {};
	let totalBytes = 0;
	const addFile = async (
		realPath: string,
		evidencePath: string,
		role: EvidenceArtifactRole,
		size: number,
	) => {
		if (size > EVIDENCE_CAPSULE_LIMIT || totalBytes + size > EVIDENCE_CAPSULE_LIMIT)
			throw new Error("Captured outputs exceed EVIDENCE_CAPSULE_LIMIT (64 MiB)");
		const { entry, base64 } = await readArtifactEntry(
			analysisId,
			realPath,
			evidencePath,
			role,
			disclosure,
			jobId,
		);
		totalBytes += entry.bytes;
		if (totalBytes > EVIDENCE_CAPSULE_LIMIT)
			throw new Error("Captured outputs exceed EVIDENCE_CAPSULE_LIMIT (64 MiB)");
		entries.push(entry);
		blobs[entry.sha256] = base64;
	};
	for (const rawItem of rawOutputs) {
		const item = asRecord(rawItem, "outputs[]");
		const rawPath = readBoundedText(item.path, "outputs[].path", { maxLength: 1024, requireString: true });
		const { realPath, evidencePath, size } = await resolveTrustedFile(rawPath, trustedCwd, trustedRunDir);
		await addFile(realPath, evidencePath, parseRole(item.role), size);
	}
	const hasReceiptEntry = entries.some(
		(entry) => entry.path.toLocaleLowerCase("en-US") === EVIDENCE_EXECUTION_RECEIPT_FILENAME,
	);
	if (executionReceiptPath && !hasReceiptEntry) {
		const receiptInfo = await stat(executionReceiptPath);
		await addFile(executionReceiptPath, EVIDENCE_EXECUTION_RECEIPT_FILENAME, "environment", receiptInfo.size);
	}
	entries.sort((left, right) => left.path.localeCompare(right.path));
	return { entries, blobs, totalBytes };
}

export async function writeCaptureBundle(
	trustedRunDir: string,
	manifest: EvidenceArtifactManifest,
	checkpoint: EvidenceCheckpoint,
	capsule: EvidenceCapsule,
): Promise<{
	readonly manifestPath: string;
	readonly checkpointPath: string;
	readonly capsulePath: string;
	readonly capsuleSha256: string;
}> {
	const manifestPath = join(trustedRunDir, EVIDENCE_MANIFEST_FILENAME);
	const checkpointPath = join(trustedRunDir, EVIDENCE_CHECKPOINT_FILENAME);
	const capsulePath = join(trustedRunDir, EVIDENCE_CAPSULE_FILENAME);
	const capsuleSerialized = serializeCapsule(capsule);
	const capsuleSha256 = sha256Hex(capsuleSerialized);
	const canonicalCheckpoint = JSON.parse(canonicalJson(checkpoint)) as EvidenceCheckpoint;
	await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	await writeFileAtomic(checkpointPath, `${JSON.stringify(canonicalCheckpoint, null, "\t")}\n`);
	await writeFileAtomic(capsulePath, capsuleSerialized);
	return { manifestPath, checkpointPath, capsulePath, capsuleSha256 };
}
