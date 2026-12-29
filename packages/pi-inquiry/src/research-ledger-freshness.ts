import {
	computeManifestHash,
	computeTrackedFileDigest,
	MAX_MANIFEST_FILES,
	scanMetadataTablePaths,
} from "./research-ledger-digest.js";
import { isPlainObject, ownProp } from "./research-ledger-schema.js";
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
	const prevByPath = new Map(activeScope.manifestFiles.map((f) => [f.path, f]));
	const allDiskPaths = await scanMetadataTablePaths(cwd, MAX_MANIFEST_FILES);
	const diskPathSet = new Set(allDiskPaths);
	const nonDiscoveredPrevCount = activeScope.manifestFiles.filter((f) => !diskPathSet.has(f.path)).length;
	const diskPaths = allDiskPaths.slice(0, Math.max(0, MAX_MANIFEST_FILES - nonDiscoveredPrevCount));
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
	const diskChanged = pendingScope !== null;
	const fObj = finding as unknown as Record<string, unknown>;
	const rawStamp = ownProp(fObj, "scopeStamp");
	const stamp = isPlainObject(rawStamp) ? rawStamp : undefined;
	const stampVer = stamp ? ownProp(stamp, "scopeVersion") : undefined;
	const stampHash = stamp ? ownProp(stamp, "manifestHash") : undefined;
	const stampLabel = stamp ? ownProp(stamp, "cohortLabel") : undefined;
	if (stampVer === activeScope.scopeVersion && stampHash === activeScope.manifestHash && !diskChanged) {
		return { scopeStatus: "aligned" };
	}
	const rawWaiver = ownProp(fObj, "scopeWaiver");
	const waiver = isPlainObject(rawWaiver) ? rawWaiver : undefined;
	if (
		waiver &&
		ownProp(waiver, "waivedBy") === "human" &&
		ownProp(waiver, "forScopeVersion") === activeScope.scopeVersion &&
		!diskChanged
	) {
		return { scopeStatus: "waived" };
	}
	if (!stamp || typeof stampVer !== "number") {
		return {
			scopeStatus: "scope_drift",
			scopeDiffSummary: `unscoped -> v${activeScope.scopeVersion} (${activeScope.cohortLabel})`,
		};
	}
	const diskNote = diskChanged
		? `, disk changed: ${[...pendingScope.changedFiles, ...pendingScope.addedFiles, ...pendingScope.removedFiles].slice(0, 3).join(", ")}`
		: "";
	return {
		scopeStatus: "scope_drift",
		scopeDiffSummary: `v${stampVer} (${String(stampLabel ?? "")}) -> v${activeScope.scopeVersion} (${activeScope.cohortLabel}${diskNote})`,
	};
}

function evaluateHumanReviewValidity(
	finding: ResearchFinding,
	freshness: FindingFreshnessEval,
	currentFileHash: string,
	activeScope: ActiveResearchScope | undefined,
): HumanReviewValidity {
	const rawReview = ownProp(finding as unknown as Record<string, unknown>, "humanReview");
	const review = isPlainObject(rawReview) ? rawReview : undefined;
	const dataVerified = review ? ownProp(review, "dataVerified") === true : false;
	const endorsed = review ? ownProp(review, "interpretationEndorsed") === true : false;
	if (!review || (!dataVerified && !endorsed)) return "current";
	const reviewedHash = ownProp(review, "reviewedAtFileHash");
	const reviewedScopeVer = ownProp(review, "reviewedAtScopeVersion");
	const fileChanged =
		freshness.fileFreshness === "stale_file" ||
		freshness.fileFreshness === "missing_file" ||
		(typeof reviewedHash === "string" && reviewedHash.length > 0 && reviewedHash !== currentFileHash);
	const scopeChanged =
		freshness.scopeStatus === "scope_drift" ||
		(activeScope !== undefined &&
			typeof reviewedScopeVer === "number" &&
			reviewedScopeVer !== activeScope.scopeVersion &&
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
