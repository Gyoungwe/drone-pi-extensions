import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { asRecord, readBoundedText } from "@gyoungwe/node-runtime/json-guard";
import {
	assertNoSymlinkEscape,
	isPathWithin,
	resolveTrustedDir,
	resolveTrustedPath,
} from "@gyoungwe/node-runtime/path-safety";
import { validateAnalysisEvidencePlan } from "./analysis-plan.js";
import {
	EVIDENCE_CAPSULE_LIMIT,
	type EvidenceArtifact,
	isSafeEvidencePath,
	validateArtifactManifest,
} from "./artifacts.js";
import { parseCapsule, validateCapsuleImport } from "./capsule.js";
import { type EvidenceCheckpoint, validateCheckpoint } from "./checkpoints.js";
import { sha256Hex } from "./digest.js";
import { type ReplayOutput, type ReplayVerification, verifyReplay } from "./replay.js";
import { isFrozenAnalysisPlanInput, validateFrozenAnalysisPlan } from "./study-plan.js";

const MAX_METADATA_JSON_BYTES = 8 * 1024 * 1024;
const RECEIPT_FILENAME = "evidence-execution-receipt.json";
const ROOT_LABEL = "trusted working directory";

export interface DiskMismatch {
	readonly path: string;
	readonly expectedSha256: string;
	readonly actualSha256: string | "missing";
}

interface TrustedFileData {
	readonly realPath: string;
	readonly bytes: Buffer;
	readonly sha256: string;
}

const readOptionalPath = (value: unknown, label: string): string | undefined =>
	value === undefined ? undefined : readBoundedText(value, label, { maxLength: 1024, requireString: true });

function parseJsonBytes(bytes: Buffer, label: string): unknown {
	try {
		return JSON.parse(bytes.toString("utf8"));
	} catch {
		throw new Error(`${label} contains invalid JSON`);
	}
}

async function readTrustedCandidate(
	trustedCwd: string,
	candidate: string,
	label: string,
	maxBytes: number,
	allowNonFile = false,
): Promise<TrustedFileData | undefined> {
	await assertNoSymlinkEscape(candidate, trustedCwd, label, ROOT_LABEL);
	let realPath: string;
	try {
		realPath = await realpath(candidate);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	if (!isPathWithin(realPath, trustedCwd)) throw new Error(`${label} escapes ${ROOT_LABEL}`);
	const info = await stat(realPath);
	if (!info.isFile()) {
		if (allowNonFile) return undefined;
		throw new Error(`${label} must be a regular file`);
	}
	const assertSize = (n: number) => {
		if (n > maxBytes) throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
	};
	assertSize(info.size);
	const bytes = await readFile(realPath);
	assertSize(bytes.byteLength);
	return { realPath, bytes, sha256: sha256Hex(bytes) };
}

async function readTrustedFileBytes(
	trustedCwd: string,
	rawPath: string,
	label: string,
	maxBytes: number,
): Promise<TrustedFileData> {
	const candidate = await resolveTrustedPath(trustedCwd, rawPath, label, ROOT_LABEL);
	const loaded = await readTrustedCandidate(trustedCwd, candidate, label, maxBytes);
	if (!loaded) throw new Error(`${label} does not exist: ${rawPath}`);
	return loaded;
}

async function readOptionalArtifactBytes(
	trustedCwd: string,
	baseDir: string,
	evidencePath: string,
): Promise<TrustedFileData | undefined> {
	if (!isSafeEvidencePath(evidencePath))
		throw new Error(`Unsafe evidence path for disk verification: ${evidencePath}`);
	const dirs = baseDir === trustedCwd ? [baseDir] : [baseDir, trustedCwd];
	for (const dir of dirs) {
		const loaded = await readTrustedCandidate(
			trustedCwd,
			resolve(dir, evidencePath),
			evidencePath,
			EVIDENCE_CAPSULE_LIMIT,
			true,
		);
		if (loaded) return loaded;
	}
	return undefined;
}

async function readTrustedJson(trustedCwd: string, rawPath: string, label: string) {
	const loaded = await readTrustedFileBytes(trustedCwd, rawPath, label, MAX_METADATA_JSON_BYTES);
	return { data: parseJsonBytes(loaded.bytes, label), realPath: loaded.realPath, sha256: loaded.sha256 };
}

async function resolveBaseDir(
	trustedCwd: string,
	rawDir: string | undefined,
	dirLabel: string,
	filePath: string | undefined,
): Promise<string> {
	if (rawDir) return resolveTrustedDir(trustedCwd, rawDir, dirLabel, ROOT_LABEL);
	return filePath ? dirname(filePath) : trustedCwd;
}

export async function validateAnalysisPlanFromInput(
	input: Record<string, unknown>,
	cwd: string,
): Promise<Record<string, unknown>> {
	const planPath = readOptionalPath(input.planPath, "planPath");
	const loaded = planPath ? await readTrustedJson(await realpath(cwd), planPath, "planPath") : undefined;
	const planData = loaded ? loaded.data : input.plan;
	const fileMeta = loaded ? { fileSha256: loaded.sha256, planPath: loaded.realPath } : {};
	if (isFrozenAnalysisPlanInput(planData)) {
		const expected = input.expectedPlanSha256 === undefined ? undefined : String(input.expectedPlanSha256);
		const frozen = validateFrozenAnalysisPlan(planData, expected);
		return {
			valid: true,
			kind: "frozen-study-plan",
			planSha256: frozen.planSha256,
			...fileMeta,
			plan: frozen,
		};
	}
	return { valid: true, ...fileMeta, plan: validateAnalysisEvidencePlan(planData) };
}

async function verifyEntriesOnDisk(
	entries: readonly EvidenceArtifact[],
	trustedCwd: string,
	baseDir: string,
): Promise<readonly DiskMismatch[]> {
	const mismatches: DiskMismatch[] = [];
	for (const entry of entries) {
		const file = await readOptionalArtifactBytes(trustedCwd, baseDir, entry.path);
		if (!file) {
			mismatches.push({ path: entry.path, expectedSha256: entry.sha256, actualSha256: "missing" });
		} else if (
			file.sha256.toLowerCase() !== entry.sha256.toLowerCase() ||
			file.bytes.byteLength !== entry.bytes
		) {
			mismatches.push({ path: entry.path, expectedSha256: entry.sha256, actualSha256: file.sha256 });
		}
	}
	return mismatches;
}

export async function validateManifestFromInput(
	input: Record<string, unknown>,
	cwd: string,
): Promise<Record<string, unknown>> {
	const manifestPath = readOptionalPath(input.manifestPath, "manifestPath");
	const rawRunDir = readOptionalPath(input.runDir, "runDir");
	const shouldVerifyDisk =
		typeof input.verifyDiskFiles === "boolean"
			? input.verifyDiskFiles
			: manifestPath !== undefined || rawRunDir !== undefined;
	const trustedCwd = manifestPath !== undefined || shouldVerifyDisk ? await realpath(cwd) : undefined;
	const loaded =
		manifestPath !== undefined && trustedCwd
			? await readTrustedJson(trustedCwd, manifestPath, "manifestPath")
			: undefined;
	const checked = validateArtifactManifest((loaded ? loaded.data : input.manifest) as never, {
		requireIdentity: true,
	});
	const base = {
		valid: checked.valid,
		errors: checked.errors,
		entries: checked.entries,
		totalBytes: checked.totalBytes,
		verifications: [...checked],
	};
	const pathMeta = loaded ? { manifestPath: loaded.realPath } : {};
	if (!shouldVerifyDisk || !trustedCwd) return { ...base, ...pathMeta };
	const baseDir = await resolveBaseDir(trustedCwd, rawRunDir, "runDir", loaded?.realPath);
	const diskMismatches = await verifyEntriesOnDisk(checked.entries, trustedCwd, baseDir);
	const diskVerified = diskMismatches.length === 0;
	const errors = [
		...checked.errors,
		...diskMismatches.map((m) =>
			m.actualSha256 === "missing"
				? `Disk file missing: ${m.path}`
				: `Disk checksum mismatch for ${m.path}: expected ${m.expectedSha256}, actual ${m.actualSha256}`,
		),
	];
	return { ...base, valid: checked.valid && diskVerified, errors, diskVerified, diskMismatches, ...pathMeta };
}

function buildCapsuleResult(
	checkpoint: EvidenceCheckpoint,
	blobCount: number,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		valid: true,
		...extra,
		checkpointId: checkpoint.id,
		analysisId: checkpoint.analysis.id,
		blobCount,
		fileCount: checkpoint.files.length,
	};
}

export async function validateCapsuleFromInput(
	input: Record<string, unknown>,
	cwd: string,
): Promise<Record<string, unknown>> {
	const capsulePath = readOptionalPath(input.capsulePath, "capsulePath");
	const loaded = capsulePath
		? await readTrustedFileBytes(await realpath(cwd), capsulePath, "capsulePath", EVIDENCE_CAPSULE_LIMIT)
		: undefined;
	const serialized = loaded
		? loaded.bytes.toString("utf8")
		: input.serialized !== undefined
			? String(input.serialized)
			: undefined;
	if (serialized !== undefined) {
		const parsed = parseCapsule(serialized);
		return buildCapsuleResult(parsed.checkpoint, Object.keys(parsed.blobs).length, {
			...(loaded ? { capsulePath: loaded.realPath } : {}),
			capsuleSha256: loaded ? loaded.sha256 : sha256Hex(serialized),
		});
	}
	const rawCapsule = asRecord(input.capsule, "capsule");
	const checkpoint = validateCapsuleImport(rawCapsule as never);
	const blobCount =
		rawCapsule.blobs && typeof rawCapsule.blobs === "object" ? Object.keys(rawCapsule.blobs).length : 0;
	return buildCapsuleResult(checkpoint, blobCount);
}

async function resolveReplayEnvironment(
	explicit: unknown,
	checkpoint: EvidenceCheckpoint,
	trustedCwd: string | undefined,
	baseDir: string | undefined,
): Promise<string | undefined> {
	if (explicit !== undefined) return String(explicit);
	if (!trustedCwd || !baseDir) return undefined;
	const loaded = await readTrustedCandidate(
		trustedCwd,
		join(baseDir, RECEIPT_FILENAME),
		RECEIPT_FILENAME,
		MAX_METADATA_JSON_BYTES,
	);
	if (loaded) {
		const parsed = asRecord(parseJsonBytes(loaded.bytes, RECEIPT_FILENAME), RECEIPT_FILENAME);
		if (typeof parsed.environmentFingerprint === "string" && parsed.environmentFingerprint.trim())
			return parsed.environmentFingerprint.trim().slice(0, 512);
	}
	return checkpoint.environmentFingerprint;
}

const isCompleteOutput = (item: unknown): item is ReplayOutput =>
	Boolean(item && typeof item === "object") &&
	typeof (item as Record<string, unknown>).sha256 === "string" &&
	typeof (item as Record<string, unknown>).bytes === "number";

async function resolveReplayOutputs(
	rawOutputs: unknown,
	checkpoint: EvidenceCheckpoint,
	trustedCwd: string | undefined,
	baseDir: string | undefined,
): Promise<readonly ReplayOutput[]> {
	if (!Array.isArray(rawOutputs) && (!trustedCwd || !baseDir)) return [];
	const items = Array.isArray(rawOutputs)
		? rawOutputs
		: checkpoint.files.filter((file) => file.kind === "output").map((file) => ({ path: file.artifact.path }));
	const resolved: ReplayOutput[] = [];
	for (const item of items) {
		const record = asRecord(item, "outputs[]");
		if (isCompleteOutput(record)) {
			resolved.push({
				path: typeof record.path === "string" ? record.path : "",
				bytes: record.bytes,
				sha256: record.sha256,
			});
			continue;
		}
		const path = readBoundedText(record.path, "outputs[].path", { maxLength: 1024, requireString: true });
		if (trustedCwd && baseDir) {
			const file = await readOptionalArtifactBytes(trustedCwd, baseDir, path);
			if (file) resolved.push({ path, bytes: file.bytes.byteLength, sha256: file.sha256 });
		}
	}
	return resolved;
}

export async function verifyReplayFromInput(
	input: Record<string, unknown>,
	cwd: string,
): Promise<ReplayVerification> {
	const checkpointPath = readOptionalPath(input.checkpointPath, "checkpointPath");
	const rawReplayDir = readOptionalPath(input.replayDir, "replayDir");
	const hasPartialOutput =
		Array.isArray(input.outputs) && input.outputs.some((item) => !isCompleteOutput(item));
	const fileMode = checkpointPath !== undefined || rawReplayDir !== undefined || hasPartialOutput;
	const trustedCwd = fileMode ? await realpath(cwd) : undefined;
	const loaded =
		checkpointPath !== undefined && trustedCwd
			? await readTrustedJson(trustedCwd, checkpointPath, "checkpointPath")
			: undefined;
	const rawCheckpoint = loaded ? loaded.data : input.checkpoint;
	const checkpoint = (fileMode ? asRecord(rawCheckpoint, "checkpoint") : rawCheckpoint) as EvidenceCheckpoint;
	if (fileMode) validateCheckpoint(checkpoint);
	const baseDir = trustedCwd
		? await resolveBaseDir(trustedCwd, rawReplayDir, "replayDir", loaded?.realPath)
		: undefined;
	const outputs = await resolveReplayOutputs(input.outputs, checkpoint, trustedCwd, baseDir);
	const environmentFingerprint = await resolveReplayEnvironment(
		input.environmentFingerprint,
		checkpoint,
		trustedCwd,
		baseDir,
	);
	return verifyReplay(checkpoint, { environmentFingerprint, outputs });
}
