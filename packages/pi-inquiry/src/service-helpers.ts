import {
	type ArtifactProvenance,
	type ArtifactRecord,
	type ArtifactRerunRecord,
	type AttemptRecord,
	type DecisionRecord,
	INQUIRY_SCHEMA_VERSION,
	LEGACY_INQUIRY_SCHEMA_VERSION,
	type QuestionRecord,
} from "./models.js";

export function buildArtifactWithReviews(
	record: ArtifactRecord,
	artifacts: readonly ArtifactRecord[],
	decisions: readonly DecisionRecord[],
): ArtifactRecord {
	const existing = artifacts.find((item) => item.id === record.id);
	const parents = artifacts.filter((item) => record.parentIds.includes(item.id));
	const pending = [
		...new Set([
			...(existing?.pendingReviewDecisionIds ?? []),
			...parents.flatMap((item) => item.pendingReviewDecisionIds ?? []),
			...decisions
				.filter(
					(item) =>
						item.status === "revoked" &&
						item.affectedArtifactIds.includes(record.id) &&
						!existing?.reviews?.some((review) => review.decisionId === item.id),
				)
				.map((item) => item.id),
		]),
	];
	return {
		...record,
		...(existing?.reviews ? { reviews: existing.reviews } : {}),
		...(pending.length ? { status: "pending-review", pendingReviewDecisionIds: pending } : {}),
		...(!pending.length &&
		(existing?.status === "pending-review" || parents.some((item) => item.status === "pending-review"))
			? { status: "pending-review" }
			: {}),
	};
}

export function validateQuestionRecord(record: QuestionRecord, projectId: string): void {
	if (
		(record.schemaVersion !== INQUIRY_SCHEMA_VERSION &&
			record.schemaVersion !== LEGACY_INQUIRY_SCHEMA_VERSION) ||
		record.projectId !== projectId ||
		!record.statement.trim()
	)
		throw new Error("Invalid question record");
}

export function validateAttemptRecord(record: AttemptRecord, projectId: string): void {
	if (
		(record.schemaVersion !== INQUIRY_SCHEMA_VERSION &&
			record.schemaVersion !== LEGACY_INQUIRY_SCHEMA_VERSION) ||
		record.projectId !== projectId
	)
		throw new Error("Invalid attempt record");
}

export function validateDecisionRecord(record: DecisionRecord, projectId: string): void {
	if (
		record.schemaVersion !== INQUIRY_SCHEMA_VERSION ||
		record.projectId !== projectId ||
		!record.id.trim() ||
		!record.summary.trim() ||
		!Array.isArray(record.basis) ||
		!Array.isArray(record.affectedArtifactIds)
	)
		throw new Error("Invalid decision record");
}

export function collectAffectedArtifactIds(
	decision: DecisionRecord,
	artifacts: readonly ArtifactRecord[],
): Set<string> {
	const affected = new Set(decision.affectedArtifactIds);
	let changed = true;
	while (changed) {
		changed = false;
		for (const artifact of artifacts) {
			if (!affected.has(artifact.id) && artifact.parentIds.some((parentId) => affected.has(parentId))) {
				affected.add(artifact.id);
				changed = true;
			}
		}
	}
	return affected;
}

export function isValidArtifactId(artifactId: string): boolean {
	return (
		typeof artifactId === "string" &&
		Boolean(artifactId.trim()) &&
		artifactId.length <= 512 &&
		![...artifactId].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
	);
}

export function createRerunRecord(
	projectId: string,
	provenance: ArtifactProvenance,
	jobId: string,
	status: "running" | "submitted",
	now: string,
): ArtifactRerunRecord {
	return {
		id: `rerun:${provenance.artifact.id}:${jobId}`,
		schemaVersion: 2,
		projectId,
		sourceArtifactId: provenance.artifact.id,
		artifact: provenance.artifact,
		jobId,
		status,
		previousSha256: provenance.artifact.sha256,
		submittedAt: now,
		updatedAt: now,
	};
}
