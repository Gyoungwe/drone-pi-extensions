/**
 * Pure deterministic risk router for memory mutations (L1_AUTO / L2_AUTO_ARCHIVE / L3_CONFIRM).
 * Precondition: caller MUST validate write fields through `guard.ts` (`validateMemoryWrite`)
 * and `chronology.ts` first; if `fields` are provided here, unsafe writes are rejected immediately.
 */

import { assertSafeMemoryWrite, type MemoryWriteValidationFields } from "./guard.js";

export type MemoryRiskTier = "L1_AUTO" | "L2_AUTO_ARCHIVE" | "L3_CONFIRM";
export type MemoryPolicyMode = "auto_reversible" | "strict_approval";

export type MemoryRiskReason =
	| "new_fact_or_pref"
	| "deterministic_dedup_or_expire"
	| "user_ask_confirmed"
	| "supersede_unlocked_pref"
	| "archive_stale_entry"
	| "demote_unlocked_core"
	| "touches_locked_rule"
	| "contradicts_high_confidence_rule"
	| "bulk_archive_over_threshold"
	| "strict_approval_mode_enabled";

export interface MemoryRiskDecision {
	readonly tier: MemoryRiskTier;
	readonly reason: MemoryRiskReason;
	readonly affectedFiles: readonly string[];
	readonly conflictWithId?: string;
}

export type MemoryMutationKind =
	| "new_fact_or_pref"
	| "user_ask_confirmed"
	| "deterministic_dedup_or_expire"
	| "near_duplicate_merge"
	| "supersede_pref"
	| "archive_stale"
	| "demote_core"
	| "delete_or_archive";

export interface RiskTargetEntry {
	readonly file: string;
	readonly id?: string;
	readonly locked?: boolean;
}

export interface MemoryRiskInput {
	readonly kind: MemoryMutationKind;
	readonly policyMode?: MemoryPolicyMode;
	/** Optional write payload to double-check through `guard.ts` before routing. */
	readonly fields?: MemoryWriteValidationFields;
	/** Active entries mutated, superseded, archived, or deleted by this operation. */
	readonly targets?: readonly RiskTargetEntry[];
	/** Additional affected file names if not already listed in `targets`. */
	readonly affectedFiles?: readonly string[];
	/** True when this mutation contradicts an unlocked high-confidence rule. */
	readonly contradictsHighConfidenceRule?: boolean;
	/** True when the incoming statement has clear newer temporal precedence over the old rule. */
	readonly hasNewerTemporalPrecedence?: boolean;
	/** Identifier/file of the conflicting rule (used on L3_CONFIRM). */
	readonly conflictWithId?: string;
	/** Cosine similarity for `near_duplicate_merge` (must be >= 0.95 for L1_AUTO). */
	readonly similarity?: number;
}

export const BULK_ARCHIVE_CONFIRM_THRESHOLD = 5;
export const AUTO_MERGE_MIN_SIMILARITY = 0.95;

function collectAffectedFiles(input: MemoryRiskInput): string[] {
	const files = new Set<string>();
	for (const target of input.targets ?? []) {
		if (target.file) files.add(target.file);
	}
	for (const file of input.affectedFiles ?? []) {
		if (file) files.add(file);
	}
	return [...files].sort();
}

function isBulkDestructiveKind(kind: MemoryMutationKind): boolean {
	return (
		kind === "delete_or_archive" ||
		kind === "archive_stale" ||
		kind === "near_duplicate_merge" ||
		kind === "supersede_pref"
	);
}

/**
 * Classify a memory mutation into L1_AUTO, L2_AUTO_ARCHIVE, or L3_CONFIRM.
 * Throws immediately if optional `fields` fail `validateMemoryWrite` (credential/BiDi/tag guard).
 */
export function classifyMemoryMutationRisk(input: MemoryRiskInput): MemoryRiskDecision {
	if (input.fields) {
		assertSafeMemoryWrite(input.fields);
	}
	const affectedFiles = collectAffectedFiles(input);
	const targets = input.targets ?? [];

	// L3_CONFIRM rule 1: strict approval policy mode
	if (input.policyMode === "strict_approval") {
		return { tier: "L3_CONFIRM", reason: "strict_approval_mode_enabled", affectedFiles };
	}

	// L3_CONFIRM rule 2: touches any locked entry
	const lockedTarget = targets.find((target) => target.locked === true);
	if (lockedTarget) {
		return {
			tier: "L3_CONFIRM",
			reason: "touches_locked_rule",
			affectedFiles,
			conflictWithId: input.conflictWithId ?? lockedTarget.id ?? lockedTarget.file,
		};
	}

	// L3_CONFIRM rule 3: contradicts unlocked high-confidence rule without clear newer temporal precedence
	if (input.contradictsHighConfidenceRule && !input.hasNewerTemporalPrecedence) {
		return {
			tier: "L3_CONFIRM",
			reason: "contradicts_high_confidence_rule",
			affectedFiles,
			...(input.conflictWithId ? { conflictWithId: input.conflictWithId } : {}),
		};
	}

	// L3_CONFIRM rule 4: bulk delete/archive exceeds threshold (> 5 active entries)
	if (isBulkDestructiveKind(input.kind) && affectedFiles.length > BULK_ARCHIVE_CONFIRM_THRESHOLD) {
		return { tier: "L3_CONFIRM", reason: "bulk_archive_over_threshold", affectedFiles };
	}

	// L2_AUTO_ARCHIVE rules
	if (input.kind === "supersede_pref") {
		return { tier: "L2_AUTO_ARCHIVE", reason: "supersede_unlocked_pref", affectedFiles };
	}
	if (input.kind === "archive_stale" || input.kind === "delete_or_archive") {
		return { tier: "L2_AUTO_ARCHIVE", reason: "archive_stale_entry", affectedFiles };
	}
	if (input.kind === "demote_core") {
		return { tier: "L2_AUTO_ARCHIVE", reason: "demote_unlocked_core", affectedFiles };
	}

	// L1_AUTO rules
	if (input.kind === "user_ask_confirmed") {
		return { tier: "L1_AUTO", reason: "user_ask_confirmed", affectedFiles };
	}
	if (input.kind === "deterministic_dedup_or_expire") {
		return { tier: "L1_AUTO", reason: "deterministic_dedup_or_expire", affectedFiles };
	}
	if (input.kind === "near_duplicate_merge") {
		if (
			typeof input.similarity === "number" &&
			input.similarity >= AUTO_MERGE_MIN_SIMILARITY &&
			affectedFiles.length <= BULK_ARCHIVE_CONFIRM_THRESHOLD
		) {
			return { tier: "L1_AUTO", reason: "deterministic_dedup_or_expire", affectedFiles };
		}
		return {
			tier: "L3_CONFIRM",
			reason: "contradicts_high_confidence_rule",
			affectedFiles,
			...(input.conflictWithId ? { conflictWithId: input.conflictWithId } : {}),
		};
	}

	return { tier: "L1_AUTO", reason: "new_fact_or_pref", affectedFiles };
}
