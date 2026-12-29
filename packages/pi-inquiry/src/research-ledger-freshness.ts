import {
	computeManifestHash,
	computeTrackedFileDigest,
	scanMetadataTablePaths,
} from "./research-ledger-digest.js";
import type {
	ActiveResearchScope,
	FileFreshnessStatus,
	FindingFreshnessEval,
	HumanReviewValidity,
	LedgerFreshnessReport,
	PendingScopeChange,
	ResearchFinding,
	ResearchLedger,
	ScopeAlignmentStatus,
	TrackedFileDigest,
} from "./research-ledger-types.js";

export {
	BOUNDED_SLICE_BYTES,
	collectTrackedDigests,
	computeManifestHash,
	computeTrackedFileDigest,
	FULL_SHA256_MAX_BYTES,
	MAX_MANIFEST_FILES,
	scanMetadataTablePaths,
} from "./research-ledger-digest.js";

async function detectPendingScopeChange(
	cwd: string,
	activeScope: ActiveResearchScope | undefined,
): Promise<PendingScopeChange | null> {
	if (!activeScope) return null;
	const diskPaths = await scanMetadataTablePaths(cwd);
	const prevByPath = new Map(activeScope.manifestFiles.map((f) => [f.path, f]));
	const changedFiles: string[] = [];
	const addedFiles: string[] = [];
	const removedFiles: string[] = [];
	const currentManifestFiles: TrackedFileDigest[] = [];
	for (const relPath of [...new Set([...prevByPath.keys(), ...diskPaths])].sort((a, b) =>
		a.localeCompare(b),
	)) {
		const prev = prevByPath.get(relPath);
		const current = await computeTrackedFileDigest(cwd, relPath, prev?.role ?? "metadata_table").catch(
			() => null,
		);
		if (prev && !current) removedFiles.push(relPath);
		else if (!prev && current) {
			addedFiles.push(relPath);
			currentManifestFiles.push(current);
		} else if (prev && current) {
			currentManifestFiles.push(current);
			if (current.digest !== prev.digest || current.mode !== prev.mode) changedFiles.push(relPath);
		}
	}
	if (changedFiles.length === 0 && addedFiles.length === 0 && removedFiles.length === 0) return null;
	return {
		detectedAt: new Date().toISOString(),
		changedFiles,
		addedFiles,
		removedFiles,
		currentManifestFiles,
	};
}

function evaluateScopeAxis(
	finding: ResearchFinding,
	activeScope: ActiveResearchScope | undefined,
	pendingScope: PendingScopeChange | null,
): { readonly scopeStatus: ScopeAlignmentStatus; readonly scopeDiffSummary?: string } {
	if (!activeScope) return { scopeStatus: "unscoped" };
	const stamp = finding.scopeStamp;
	if (!stamp) {
		return {
			scopeStatus: "scope_drift",
			scopeDiffSummary: `unscoped -> v${activeScope.scopeVersion} (${activeScope.cohortLabel})`,
		};
	}
	const diskChanged = pendingScope !== null;
	if (
		stamp.scopeVersion === activeScope.scopeVersion &&
		stamp.manifestHash === activeScope.manifestHash &&
		!diskChanged
	) {
		return { scopeStatus: "aligned" };
	}
	if (
		finding.scopeWaiver?.waivedBy === "human" &&
		finding.scopeWaiver.forScopeVersion === activeScope.scopeVersion &&
		!diskChanged
	) {
		return { scopeStatus: "waived" };
	}
	const diskNote = diskChanged
		? `, disk changed: ${[...pendingScope.changedFiles, ...pendingScope.addedFiles, ...pendingScope.removedFiles].slice(0, 3).join(", ")}`
		: "";
	return {
		scopeStatus: "scope_drift",
		scopeDiffSummary: `v${stamp.scopeVersion} (${stamp.cohortLabel}) -> v${activeScope.scopeVersion} (${activeScope.cohortLabel}${diskNote})`,
	};
}

function evaluateHumanReviewValidity(
	finding: ResearchFinding,
	freshness: FindingFreshnessEval,
	currentFileHash: string,
	activeScope: ActiveResearchScope | undefined,
): HumanReviewValidity {
	const review = finding.humanReview;
	if (!review || (!review.dataVerified && !review.interpretationEndorsed)) return "current";
	const fileChanged =
		freshness.fileFreshness === "stale_file" ||
		freshness.fileFreshness === "missing_file" ||
		Boolean(review.reviewedAtFileHash && review.reviewedAtFileHash !== currentFileHash);
	const scopeChanged =
		freshness.scopeStatus === "scope_drift" ||
		(activeScope !== undefined &&
			review.reviewedAtScopeVersion !== undefined &&
			review.reviewedAtScopeVersion !== activeScope.scopeVersion &&
			freshness.scopeStatus !== "waived");
	if (fileChanged && scopeChanged) return "needs_recheck_both";
	if (fileChanged) return "needs_recheck_file";
	return scopeChanged ? "needs_recheck_scope" : "current";
}

async function evaluateFindingFiles(cwd: string, tracked: readonly TrackedFileDigest[]) {
	const changedFiles: string[] = [];
	const missingFiles: string[] = [];
	const liveDigests: TrackedFileDigest[] = [];
	for (const tf of tracked) {
		const current = await computeTrackedFileDigest(cwd, tf.path, tf.role).catch(() => null);
		if (!current) missingFiles.push(tf.path);
		else {
			liveDigests.push(current);
			if (current.digest !== tf.digest || current.mode !== tf.mode) changedFiles.push(tf.path);
		}
	}
	const fileFreshness: FileFreshnessStatus =
		tracked.length === 0
			? "untracked"
			: missingFiles.length > 0
				? "missing_file"
				: changedFiles.length > 0
					? "stale_file"
					: "fresh";
	return { fileFreshness, changedFiles, missingFiles, currentFileHash: computeManifestHash(liveDigests) };
}

/** Evaluate dual-axis file freshness and scope alignment across all findings in a ledger. */
export async function evaluateLedgerFreshness(
	cwd: string,
	ledger: ResearchLedger | null,
): Promise<LedgerFreshnessReport> {
	if (!ledger) {
		return {
			freshnessByFindingId: {},
			humanReviewValidityByFindingId: {},
			pendingScopeChange: null,
			driftWarnings: [],
		};
	}
	const pendingScopeChange = await detectPendingScopeChange(cwd, ledger.activeScope);
	const freshnessByFindingId: Record<string, FindingFreshnessEval> = {};
	const humanReviewValidityByFindingId: Record<string, HumanReviewValidity> = {};
	const driftWarnings: string[] = [];
	for (const finding of ledger.findings) {
		const fileEval = await evaluateFindingFiles(cwd, finding.trackedFiles ?? []);
		const { scopeStatus, scopeDiffSummary } = evaluateScopeAxis(
			finding,
			ledger.activeScope,
			pendingScopeChange,
		);
		const evalResult: FindingFreshnessEval = {
			fileFreshness: fileEval.fileFreshness,
			changedFiles: fileEval.changedFiles,
			missingFiles: fileEval.missingFiles,
			scopeStatus,
			...(scopeDiffSummary ? { scopeDiffSummary } : {}),
		};
		freshnessByFindingId[finding.id] = evalResult;
		humanReviewValidityByFindingId[finding.id] = evaluateHumanReviewValidity(
			finding,
			evalResult,
			fileEval.currentFileHash,
			ledger.activeScope,
		);
		if (fileEval.fileFreshness === "missing_file") {
			driftWarnings.push(`${finding.id}: MISSING_FILE (${fileEval.missingFiles.join(", ")})`);
		} else if (fileEval.fileFreshness === "stale_file") {
			driftWarnings.push(`${finding.id}: STALE_FILE (${fileEval.changedFiles.join(", ")})`);
		}
		if (scopeStatus === "scope_drift") {
			driftWarnings.push(`${finding.id}: SCOPE_DRIFT (${scopeDiffSummary ?? "scope changed"})`);
		}
	}
	if (pendingScopeChange) {
		const touched = [
			...pendingScopeChange.changedFiles,
			...pendingScopeChange.addedFiles,
			...pendingScopeChange.removedFiles,
		];
		driftWarnings.push(`SCOPE_PENDING_DISK_CHANGE: ${touched.slice(0, 6).join(", ")}`);
	}
	return { freshnessByFindingId, humanReviewValidityByFindingId, pendingScopeChange, driftWarnings };
}
