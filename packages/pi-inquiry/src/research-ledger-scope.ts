import {
	computeManifestHash,
	computeTrackedFileDigest,
	MAX_MANIFEST_FILES,
	scanMetadataTablePaths,
} from "./research-ledger-freshness.js";
import {
	isPlainObject,
	ownProp,
	validateBoundedText,
	validateOptionalBoundedText,
	validateRelativePathList,
} from "./research-ledger-schema.js";
import type {
	ActiveResearchScope,
	FindingHumanReview,
	FindingScopeStamp,
	FindingScopeWaiver,
	ResearchFinding,
	ResearchLedger,
	TrackedFileDigest,
} from "./research-ledger-types.js";

const MAX_COHORT_LABEL_CHARS = 160;
const MAX_COMPARISON_SPEC_CHARS = 240;
const MAX_INCLUSION_CRITERIA_CHARS = 300;
const MAX_REASON_CHARS = 240;

export interface SetResearchScopeInput {
	readonly cohortLabel: unknown;
	readonly comparisonSpec?: unknown;
	readonly inclusionCriteria?: unknown;
	readonly manifestPaths?: unknown;
	readonly updatedReason?: unknown;
	readonly now?: string;
}

export interface ApplyHumanReviewInput {
	readonly findingId: string;
	readonly dataVerified?: boolean;
	readonly interpretationEndorsed?: boolean;
	readonly note?: string;
	readonly now?: string;
}

export interface ApplyScopeWaiverInput {
	readonly findingId: string;
	readonly reason: string;
	readonly forScopeVersion?: number;
	readonly now?: string;
}

export function createFindingScopeStamp(
	scope: ActiveResearchScope | undefined,
	now: string,
): FindingScopeStamp | undefined {
	if (!scope) return undefined;
	return {
		scopeVersion: scope.scopeVersion,
		cohortLabel: scope.cohortLabel,
		manifestHash: scope.manifestHash,
		stampedAt: now,
	};
}

/** Monotonically increment `scopeVersion` and capture bounded digests for manifest files. */
export async function setResearchScope(
	cwd: string,
	current: ResearchLedger,
	input: SetResearchScopeInput,
): Promise<{ readonly ledger: ResearchLedger; readonly activeScope: ActiveResearchScope }> {
	const cohortLabel = validateBoundedText(input.cohortLabel, "cohortLabel", MAX_COHORT_LABEL_CHARS);
	const comparisonSpec = validateOptionalBoundedText(
		input.comparisonSpec,
		"comparisonSpec",
		MAX_COMPARISON_SPEC_CHARS,
	);
	const inclusionCriteria = validateOptionalBoundedText(
		input.inclusionCriteria,
		"inclusionCriteria",
		MAX_INCLUSION_CRITERIA_CHARS,
	);
	const updatedReason = validateOptionalBoundedText(input.updatedReason, "updatedReason", MAX_REASON_CHARS);
	const explicitPaths = validateRelativePathList(input.manifestPaths, "manifestPaths") ?? [];
	const discoveredPaths = await scanMetadataTablePaths(cwd, MAX_MANIFEST_FILES);
	const explicitSet = new Set(explicitPaths);
	const prioritized = [...new Set([...explicitPaths, ...discoveredPaths])].slice(0, MAX_MANIFEST_FILES);
	const mergedPaths = prioritized.sort((a, b) => a.localeCompare(b));

	const now = input.now ?? new Date().toISOString();
	const manifestFiles: TrackedFileDigest[] = [];
	for (const relPath of mergedPaths) {
		const role = explicitSet.has(relPath) ? "input_data" : "metadata_table";
		const digest = await computeTrackedFileDigest(cwd, relPath, role, now);
		if (!digest) {
			if (explicitSet.has(relPath)) {
				throw new Error(`Manifest file not found or not a regular file: ${relPath}`);
			}
			continue;
		}
		manifestFiles.push(digest);
	}

	const nextVersion = (current.activeScope?.scopeVersion ?? 0) + 1;
	const activeScope: ActiveResearchScope = {
		scopeVersion: nextVersion,
		cohortLabel,
		...(comparisonSpec ? { comparisonSpec } : {}),
		...(inclusionCriteria ? { inclusionCriteria } : {}),
		manifestFiles,
		manifestHash: computeManifestHash(manifestFiles),
		updatedAt: now,
		...(updatedReason ? { updatedReason } : {}),
	};
	const ledger: ResearchLedger = {
		...current,
		schemaVersion: 2,
		activeScope,
		auditMeta: { ...current.auditMeta, updatedAt: now },
	};
	return { ledger, activeScope };
}

/** Host-only human confirmation helper (never exposed to agent tool schema). */
export async function applyHumanReview(
	cwd: string,
	current: ResearchLedger,
	input: ApplyHumanReviewInput,
): Promise<{ readonly ledger: ResearchLedger; readonly finding: ResearchFinding }> {
	if (!isPlainObject(input)) throw new Error("Human review input must be an object");
	const findingId = validateBoundedText(ownProp(input, "findingId"), "findingId", 32);
	const idx = current.findings.findIndex((f) => f.id === findingId);
	if (idx < 0) throw new Error(`Finding not found: ${findingId}`);
	const existing = current.findings[idx] as ResearchFinding;
	const rawDataVerified = ownProp(input, "dataVerified");
	if (rawDataVerified !== undefined && typeof rawDataVerified !== "boolean") {
		throw new Error("dataVerified must be a boolean");
	}
	const rawEndorsed = ownProp(input, "interpretationEndorsed");
	if (rawEndorsed !== undefined && typeof rawEndorsed !== "boolean") {
		throw new Error("interpretationEndorsed must be a boolean");
	}
	const note = validateOptionalBoundedText(ownProp(input, "note"), "note", MAX_REASON_CHARS);
	const rawNow = ownProp(input, "now");
	const now = typeof rawNow === "string" && rawNow.trim() ? rawNow : new Date().toISOString();

	const liveDigests: TrackedFileDigest[] = [];
	for (const tf of existing.trackedFiles ?? []) {
		const currentDigest = await computeTrackedFileDigest(cwd, tf.path, tf.role, now).catch(() => null);
		if (currentDigest) liveDigests.push(currentDigest);
	}
	const prev = existing.humanReview;
	const nextDataVerified = rawDataVerified !== undefined ? rawDataVerified : prev?.dataVerified;
	const nextEndorsed = rawEndorsed !== undefined ? rawEndorsed : prev?.interpretationEndorsed;
	const humanReview: FindingHumanReview = {
		...(nextDataVerified !== undefined ? { dataVerified: nextDataVerified } : {}),
		...(rawDataVerified === true
			? { dataVerifiedAt: now }
			: prev?.dataVerifiedAt && nextDataVerified !== false
				? { dataVerifiedAt: prev.dataVerifiedAt }
				: {}),
		...(nextEndorsed !== undefined ? { interpretationEndorsed: nextEndorsed } : {}),
		...(rawEndorsed === true
			? { interpretationEndorsedAt: now }
			: prev?.interpretationEndorsedAt && nextEndorsed !== false
				? { interpretationEndorsedAt: prev.interpretationEndorsedAt }
				: {}),
		reviewedAtFileHash: computeManifestHash(liveDigests),
		...(current.activeScope ? { reviewedAtScopeVersion: current.activeScope.scopeVersion } : {}),
		...(note !== undefined ? { note } : prev?.note ? { note: prev.note } : {}),
	};
	const updated: ResearchFinding = { ...existing, humanReview };
	const findings = current.findings.map((f, i) => (i === idx ? updated : f));
	return {
		ledger: {
			...current,
			schemaVersion: 2,
			findings,
			auditMeta: { ...current.auditMeta, updatedAt: now },
		},
		finding: updated,
	};
}

/** Host-only human scope-drift waiver helper (never exposed to agent tool schema). */
export function applyScopeWaiver(
	current: ResearchLedger,
	input: ApplyScopeWaiverInput,
): { readonly ledger: ResearchLedger; readonly finding: ResearchFinding } {
	if (!isPlainObject(input)) throw new Error("Scope waiver input must be an object");
	const findingId = validateBoundedText(ownProp(input, "findingId"), "findingId", 32);
	const reason = validateBoundedText(ownProp(input, "reason"), "reason", MAX_REASON_CHARS);
	const idx = current.findings.findIndex((f) => f.id === findingId);
	if (idx < 0) throw new Error(`Finding not found: ${findingId}`);
	const rawVer = ownProp(input, "forScopeVersion");
	const targetVersion = rawVer !== undefined ? rawVer : current.activeScope?.scopeVersion;
	if (typeof targetVersion !== "number" || !Number.isSafeInteger(targetVersion) || targetVersion < 1) {
		throw new Error("Cannot waive scope drift without an active scopeVersion");
	}
	const rawNow = ownProp(input, "now");
	const now = typeof rawNow === "string" && rawNow.trim() ? rawNow : new Date().toISOString();
	const scopeWaiver: FindingScopeWaiver = {
		forScopeVersion: targetVersion,
		reason,
		waivedAt: now,
		waivedBy: "human",
	};
	const existing = current.findings[idx] as ResearchFinding;
	const updated: ResearchFinding = { ...existing, scopeWaiver };
	const findings = current.findings.map((f, i) => (i === idx ? updated : f));
	return {
		ledger: {
			...current,
			schemaVersion: 2,
			findings,
			auditMeta: { ...current.auditMeta, updatedAt: now },
		},
		finding: updated,
	};
}
