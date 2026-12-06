import { realpath } from "node:fs/promises";
import { asRecord, readBoundedText } from "@gyoungwe/node-runtime/json-guard";
import { type AnalysisEvidencePlan, validateAnalysisEvidencePlan } from "./analysis-plan.js";
import {
	type EvidenceAccessLevel,
	type EvidenceArtifact,
	type EvidenceArtifactManifest,
	type EvidenceArtifactRole,
	validateArtifactManifest,
} from "./artifacts.js";
import { createEvidenceCapsule, validateCapsuleImport } from "./capsule.js";
import {
	collectArtifacts,
	readTrustedPlanJson,
	resolveTrustedRunDir,
	writeCaptureBundle,
	writeExecutionReceiptFile,
} from "./capture-files.js";
import { createCheckpoint, type EvidenceAnalysisSnapshot, type FrozenEvidenceFile } from "./checkpoints.js";
import { isSha256 } from "./digest.js";
import { createEvidenceProvenance } from "./provenance.js";
import {
	isFrozenAnalysisPlanInput,
	type LiteratureEvidenceRef,
	validateFrozenAnalysisPlan,
	validateLiteratureRefs,
} from "./study-plan.js";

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
	readonly planSha256?: string;
	readonly frozenPlanPath?: string;
	readonly hypothesisId?: string;
	readonly literatureRefs?: readonly LiteratureEvidenceRef[];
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
	readonly planSha256?: string;
	readonly hypothesisId?: string;
	readonly literatureRefCount?: number;
}

export interface EvidenceCaptureResult {
	readonly manifestPath: string;
	readonly checkpointPath: string;
	readonly capsulePath: string;
	readonly capsuleSha256: string;
	readonly executionReceiptPath?: string;
	readonly checkpointId: string;
	readonly manifest: EvidenceArtifactManifest;
	readonly capsuleSummary: EvidenceCapsuleSummary;
}

function readRequiredText(value: unknown, label: string, maxLength = 256): string {
	return readBoundedText(value, label, { maxLength, requireString: true });
}

function parseDisclosure(value: unknown): EvidenceAccessLevel {
	if (value === undefined) return "restricted";
	if (typeof value !== "string" || !VALID_DISCLOSURES.has(value as EvidenceAccessLevel))
		throw new Error("disclosure must be public, restricted, or private");
	return value as EvidenceAccessLevel;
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

interface PlanBinding {
	readonly planSha256?: string;
	readonly hypothesisId?: string;
	readonly literatureRefs?: readonly LiteratureEvidenceRef[];
}

async function resolvePlanBinding(
	input: Record<string, unknown>,
	trustedCwd: string,
	trustedRunDir: string,
): Promise<{ readonly analysisPlan?: AnalysisEvidencePlan; readonly binding: PlanBinding }> {
	const explicitSha =
		input.planSha256 === undefined ? undefined : readRequiredText(input.planSha256, "planSha256", 64);
	if (explicitSha !== undefined && !isSha256(explicitSha))
		throw new Error("planSha256 must be a valid SHA-256 digest");
	let hypothesisId =
		input.hypothesisId === undefined ? undefined : readRequiredText(input.hypothesisId, "hypothesisId", 128);
	const literatureRefs =
		input.literatureRefs === undefined ? undefined : validateLiteratureRefs(input.literatureRefs);
	let analysisPlan: AnalysisEvidencePlan | undefined;
	let planSha256 = explicitSha?.toLowerCase();
	if (input.analysisPlan !== undefined) {
		if (isFrozenAnalysisPlanInput(input.analysisPlan)) {
			const frozen = validateFrozenAnalysisPlan(input.analysisPlan, planSha256);
			planSha256 = frozen.planSha256;
			if (hypothesisId && hypothesisId !== frozen.hypothesisId)
				throw new Error("hypothesisId does not match frozen analysis plan");
			hypothesisId = hypothesisId ?? frozen.hypothesisId;
		} else {
			analysisPlan = validateAnalysisEvidencePlan(input.analysisPlan);
		}
	}
	if (input.frozenPlanPath !== undefined) {
		const rawPlanPath = readRequiredText(input.frozenPlanPath, "frozenPlanPath", 1024);
		const parsed = await readTrustedPlanJson(trustedCwd, trustedRunDir, rawPlanPath, false);
		const frozen = validateFrozenAnalysisPlan(parsed, planSha256);
		planSha256 = frozen.planSha256;
		if (hypothesisId && hypothesisId !== frozen.hypothesisId)
			throw new Error("hypothesisId does not match frozenPlanPath");
		hypothesisId = hypothesisId ?? frozen.hypothesisId;
	} else if (planSha256) {
		const persisted = await readTrustedPlanJson(trustedCwd, trustedRunDir, "analysis-plan.json", true);
		if (persisted !== undefined) {
			const frozen = validateFrozenAnalysisPlan(persisted, planSha256);
			if (hypothesisId && hypothesisId !== frozen.hypothesisId)
				throw new Error("hypothesisId does not match runDir analysis-plan.json");
			hypothesisId = hypothesisId ?? frozen.hypothesisId;
		}
	}
	return {
		analysisPlan,
		binding: {
			...(planSha256 ? { planSha256 } : {}),
			...(hypothesisId ? { hypothesisId } : {}),
			...(literatureRefs && literatureRefs.length > 0 ? { literatureRefs } : {}),
		},
	};
}

function buildSnapshot(
	analysisId: string,
	entries: readonly EvidenceArtifact[],
	environmentFingerprint: string,
	plan: AnalysisEvidencePlan | undefined,
	binding: PlanBinding,
	now: string,
): EvidenceAnalysisSnapshot {
	const provenance = createEvidenceProvenance({
		...(plan ? { adapter: plan.adapter, method: plan.method } : {}),
		...(plan ? { adapterSnapshotSha256: plan.adapterSnapshotSha256 } : {}),
		...(binding.planSha256 ? { planSha256: binding.planSha256 } : {}),
		...(binding.hypothesisId ? { hypothesisId: binding.hypothesisId } : {}),
		...(binding.literatureRefs ? { literatureRefs: binding.literatureRefs } : {}),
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

/** Hash verified workspace outputs, validate manifest and capsule, and write artifacts atomically. */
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
	const environmentFingerprint = extractEnvironmentFingerprint(input.environmentFingerprint, receipt);
	const trustedCwd = await realpath(cwd);
	const trustedRunDir = await resolveTrustedRunDir(trustedCwd, rawRunDir);
	const { analysisPlan: validatedPlan, binding } = await resolvePlanBinding(input, trustedCwd, trustedRunDir);
	const executionReceiptPath = receipt ? await writeExecutionReceiptFile(trustedRunDir, receipt) : undefined;
	const { entries, blobs, totalBytes } = await collectArtifacts(
		analysisId,
		input.outputs,
		disclosure,
		extractJobId(receipt),
		trustedCwd,
		trustedRunDir,
		executionReceiptPath,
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
		analysis: buildSnapshot(analysisId, entries, environmentFingerprint, validatedPlan, binding, now),
		files,
		environmentFingerprint,
		createdAt: now,
	});
	const capsule = createEvidenceCapsule(checkpoint, blobs, "private");
	validateCapsuleImport(capsule);
	const written = await writeCaptureBundle(trustedRunDir, manifest, checkpoint, capsule);
	const capsuleSummary: EvidenceCapsuleSummary = {
		format: capsule.format,
		version: capsule.version,
		checkpointId: checkpoint.id,
		analysisId,
		disclosure,
		fileCount: entries.length,
		blobCount: Object.keys(blobs).length,
		totalBytes,
		environmentFingerprint,
		...(binding.planSha256 ? { planSha256: binding.planSha256 } : {}),
		...(binding.hypothesisId ? { hypothesisId: binding.hypothesisId } : {}),
		...(binding.literatureRefs ? { literatureRefCount: binding.literatureRefs.length } : {}),
	};
	return {
		...written,
		...(executionReceiptPath ? { executionReceiptPath } : {}),
		checkpointId: checkpoint.id,
		manifest,
		capsuleSummary,
	};
}
