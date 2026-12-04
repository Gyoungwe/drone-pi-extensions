import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type AnalysisEvidencePlan, validateAnalysisEvidencePlan } from "./analysis-plan.js";
import {
	EVIDENCE_CAPSULE_LIMIT,
	type EvidenceAccessLevel,
	type EvidenceArtifact,
	type EvidenceArtifactManifest,
	type EvidenceArtifactRole,
	isSafeEvidencePath,
	validateArtifactManifest,
} from "./artifacts.js";
import { createEvidenceCapsule, serializeCapsule, validateCapsuleImport } from "./capsule.js";
import { createCheckpoint, type EvidenceAnalysisSnapshot, type FrozenEvidenceFile } from "./checkpoints.js";
import { sha256Hex } from "./digest.js";
import { createEvidenceProvenance } from "./provenance.js";

const VALID_ROLES = new Set<EvidenceArtifactRole>(["input", "output", "code", "environment", "review"]);
const VALID_DISCLOSURES = new Set<EvidenceAccessLevel>(["public", "restricted", "private"]);

export interface EvidenceCaptureOutputInput {
	readonly path: string;
	readonly role?: EvidenceArtifactRole;
	readonly mediaType?: string;
	readonly label?: string;
}

export interface EvidenceCaptureInput {
	readonly analysisId: string;
	readonly runDir: string;
	readonly outputs: readonly EvidenceCaptureOutputInput[];
	readonly executionReceipt?: Readonly<Record<string, unknown>>;
	readonly environmentFingerprint?: string;
	readonly analysisPlan?: unknown;
	readonly disclosure?: EvidenceAccessLevel;
}

export interface EvidenceCapsuleSummary {
	readonly format: "drone-evidence-capsule";
	readonly version: 1;
	readonly checkpointId: string;
	readonly analysisId: string;
	readonly disclosure: EvidenceAccessLevel;
	readonly fileCount: number;
	readonly blobCount: number;
	readonly totalBytes: number;
	readonly environmentFingerprint: string;
}

export interface EvidenceCaptureResult {
	readonly manifestPath: string;
	readonly capsulePath: string;
	readonly checkpointId: string;
	readonly manifest: EvidenceArtifactManifest;
	readonly capsuleSummary: EvidenceCapsuleSummary;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function readRequiredText(value: unknown, label: string, maxLength = 256): string {
	if (typeof value !== "string") throw new Error(`${label} must be a non-empty string`);
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > maxLength || trimmed.includes("\u0000"))
		throw new Error(`${label} must be a non-empty bounded string`);
	return trimmed;
}

function isWithin(target: string, root: string): boolean {
	return target === root || target.startsWith(`${root}${sep}`);
}

async function resolveTrustedRunDir(trustedCwd: string, rawRunDir: string): Promise<string> {
	const candidate = resolve(trustedCwd, rawRunDir);
	if (!isWithin(candidate, trustedCwd))
		throw new Error("runDir must stay within the trusted working directory");
	let probe = candidate;
	while (true) {
		try {
			const realProbe = await realpath(probe);
			if (!isWithin(realProbe, trustedCwd))
				throw new Error("runDir traverses a symlink outside the trusted working directory");
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") throw error;
			const parent = dirname(probe);
			if (parent === probe) throw new Error("Unable to resolve trusted ancestor for runDir");
			probe = parent;
		}
	}
	await mkdir(candidate, { recursive: true });
	const trustedRunDir = await realpath(candidate);
	if (!isWithin(trustedRunDir, trustedCwd))
		throw new Error("runDir resolved outside the trusted working directory");
	const info = await stat(trustedRunDir);
	if (!info.isDirectory()) throw new Error("runDir must be a directory");
	return trustedRunDir;
}

async function resolveTrustedFile(
	rawPath: string,
	trustedCwd: string,
	trustedRunDir: string,
): Promise<{ readonly realPath: string; readonly evidencePath: string }> {
	if (!rawPath || rawPath.includes("\u0000")) throw new Error("Output path must be a non-empty string");
	const candidates = isAbsolute(rawPath)
		? [rawPath]
		: [resolve(trustedRunDir, rawPath), resolve(trustedCwd, rawPath)];
	let realPath: string | undefined;
	for (const candidate of candidates) {
		try {
			realPath = await realpath(candidate);
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") throw error;
		}
	}
	if (!realPath) throw new Error(`Output file does not exist: ${rawPath}`);
	if (!isWithin(realPath, trustedRunDir) && !isWithin(realPath, trustedCwd))
		throw new Error(`Output path escapes trusted workspace or run directory: ${rawPath}`);
	const info = await stat(realPath);
	if (!info.isFile()) throw new Error(`Output path must be a regular file: ${rawPath}`);
	const rel = isWithin(realPath, trustedRunDir)
		? relative(trustedRunDir, realPath)
		: relative(trustedCwd, realPath);
	const evidencePath = rel.split(sep).join("/");
	if (!isSafeEvidencePath(evidencePath))
		throw new Error(`Output path is not a safe portable evidence path: ${evidencePath}`);
	return { realPath, evidencePath };
}

function parseDisclosure(value: unknown): EvidenceAccessLevel {
	if (value === undefined) return "restricted";
	if (typeof value !== "string" || !VALID_DISCLOSURES.has(value as EvidenceAccessLevel))
		throw new Error("disclosure must be public, restricted, or private");
	return value as EvidenceAccessLevel;
}

function parseRole(value: unknown): EvidenceArtifactRole {
	if (value === undefined) return "output";
	if (typeof value !== "string" || !VALID_ROLES.has(value as EvidenceArtifactRole))
		throw new Error("output role must be input, output, code, environment, or review");
	return value as EvidenceArtifactRole;
}

function extractJobId(receipt: Record<string, unknown> | undefined): string | undefined {
	if (!receipt) return undefined;
	for (const key of ["requestId", "jobId", "executionId", "sessionId"]) {
		const candidate = receipt[key];
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 128);
	}
	return undefined;
}

function extractEnvironmentFingerprint(
	explicit: unknown,
	receipt: Record<string, unknown> | undefined,
): string {
	if (explicit !== undefined) return readRequiredText(explicit, "environmentFingerprint", 512);
	if (receipt) {
		for (const key of ["environmentFingerprint", "image", "RVersion", "runtime"]) {
			const candidate = receipt[key];
			if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 512);
		}
	}
	return "captured-host";
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
	const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(tempPath, content, "utf8");
		await rename(tempPath, filePath);
	} catch (error) {
		await unlink(tempPath).catch(() => undefined);
		throw error;
	}
}

async function collectArtifacts(
	analysisId: string,
	rawOutputs: readonly unknown[],
	disclosure: EvidenceAccessLevel,
	jobId: string | undefined,
	trustedCwd: string,
	trustedRunDir: string,
): Promise<{
	readonly entries: readonly EvidenceArtifact[];
	readonly blobs: Readonly<Record<string, string>>;
	readonly totalBytes: number;
}> {
	const entries: EvidenceArtifact[] = [];
	const blobs: Record<string, string> = {};
	let totalBytes = 0;
	for (const rawItem of rawOutputs) {
		const item = asRecord(rawItem, "outputs[]");
		const rawPath = readRequiredText(item.path, "outputs[].path", 1024);
		const role = parseRole(item.role);
		const { realPath, evidencePath } = await resolveTrustedFile(rawPath, trustedCwd, trustedRunDir);
		const bytes = await readFile(realPath);
		const digest = sha256Hex(bytes);
		totalBytes += bytes.byteLength;
		if (totalBytes > EVIDENCE_CAPSULE_LIMIT)
			throw new Error("Captured outputs exceed EVIDENCE_CAPSULE_LIMIT (64 MiB)");
		entries.push({
			artifactId: `artifact-${sha256Hex(`${analysisId}:${evidencePath}`).slice(0, 16)}`,
			versionId: `ver-${sha256Hex(`${analysisId}:${evidencePath}:${digest}`).slice(0, 16)}`,
			path: evidencePath,
			sha256: digest,
			bytes: bytes.byteLength,
			role,
			accessLevel: disclosure,
			parentVersionIds: [],
			...(jobId ? { producedByJobId: jobId } : {}),
		});
		blobs[digest] = bytes.toString("base64");
	}
	entries.sort((left, right) => left.path.localeCompare(right.path));
	return { entries, blobs, totalBytes };
}

function buildSnapshot(
	analysisId: string,
	entries: readonly EvidenceArtifact[],
	environmentFingerprint: string,
	plan: AnalysisEvidencePlan | undefined,
	now: string,
): EvidenceAnalysisSnapshot {
	const provenance = createEvidenceProvenance({
		...(plan ? { adapter: plan.adapter, method: plan.method } : {}),
		...(plan ? { adapterSnapshotSha256: plan.adapterSnapshotSha256 } : {}),
		environmentFingerprint,
		artifacts: entries,
		observedAt: now,
	});
	return {
		version: 1,
		id: analysisId,
		question: plan
			? `Analysis ${plan.analysis.id} (${plan.adapter.id}@${plan.adapter.version})`
			: `Evidence capture for ${analysisId}`,
		assay: plan?.adapter.id ?? "general",
		mode: plan?.readiness.inferentialClaimsAllowed ? "inferential" : "exploratory",
		...(plan ? { adapter: plan.adapter, readiness: plan.readiness } : {}),
		provenance,
	};
}

/** Hash verified workspace outputs, validate manifest and capsule, and write both atomically. */
export async function captureEvidence(rawInput: unknown, cwd: string): Promise<EvidenceCaptureResult> {
	const input = asRecord(rawInput, "params");
	const analysisId = readRequiredText(input.analysisId, "analysisId", 128);
	if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(analysisId))
		throw new Error("analysisId contains invalid characters");
	const rawRunDir = readRequiredText(input.runDir, "runDir", 1024);
	if (!Array.isArray(input.outputs) || input.outputs.length === 0)
		throw new Error("outputs must be a non-empty array");
	const disclosure = parseDisclosure(input.disclosure);
	const receipt =
		input.executionReceipt === undefined ? undefined : asRecord(input.executionReceipt, "executionReceipt");
	const validatedPlan =
		input.analysisPlan === undefined ? undefined : validateAnalysisEvidencePlan(input.analysisPlan);
	const environmentFingerprint = extractEnvironmentFingerprint(input.environmentFingerprint, receipt);
	const trustedCwd = await realpath(cwd);
	const trustedRunDir = await resolveTrustedRunDir(trustedCwd, rawRunDir);
	const { entries, blobs, totalBytes } = await collectArtifacts(
		analysisId,
		input.outputs,
		disclosure,
		extractJobId(receipt),
		trustedCwd,
		trustedRunDir,
	);
	const manifest: EvidenceArtifactManifest = { version: 1, entries, totalBytes };
	const manifestCheck = validateArtifactManifest(manifest, { requireIdentity: true });
	if (!manifestCheck.valid)
		throw new Error(`Captured manifest failed validation: ${manifestCheck.errors.join("; ")}`);
	const now = new Date().toISOString();
	const files: readonly FrozenEvidenceFile[] = entries.map((artifact) => ({
		artifact,
		kind: artifact.role,
	}));
	const checkpoint = createCheckpoint({
		analysis: buildSnapshot(analysisId, entries, environmentFingerprint, validatedPlan, now),
		files,
		environmentFingerprint,
		createdAt: now,
	});
	const capsule = createEvidenceCapsule(checkpoint, blobs, "private");
	validateCapsuleImport(capsule);
	const manifestPath = join(trustedRunDir, "evidence-manifest.json");
	const capsulePath = join(trustedRunDir, "evidence-capsule.json");
	await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	await writeFileAtomic(capsulePath, serializeCapsule(capsule));
	return {
		manifestPath,
		capsulePath,
		checkpointId: checkpoint.id,
		manifest,
		capsuleSummary: {
			format: capsule.format,
			version: capsule.version,
			checkpointId: checkpoint.id,
			analysisId,
			disclosure,
			fileCount: entries.length,
			blobCount: Object.keys(blobs).length,
			totalBytes,
			environmentFingerprint,
		},
	};
}
