/**
 * Reply-Only semantic consolidation plan types and strict JSON schema validator.
 */

import type { MemoryType } from "./entries.js";
import { validateMemoryWrite } from "./guard.js";
import type { MemoryLocation } from "./locations.js";
import type { MemoryRiskReason } from "./risk-router.js";

export interface SleepReadOnlyEntrySnapshot {
	readonly file: string;
	readonly name: string;
	readonly type: MemoryType;
	readonly body: string;
	readonly locked: boolean;
	readonly savedAt?: string;
	readonly sentAt?: string;
}

export interface SleepReadOnlySnapshot {
	readonly untrustedData: true;
	readonly layer: MemoryLocation["layer"];
	readonly entries: readonly SleepReadOnlyEntrySnapshot[];
}

export interface ConsolidationMergeAction {
	readonly primaryFile: string;
	readonly secondaryFiles: readonly string[];
	readonly mergedName: string;
	readonly mergedBody: string;
	readonly similarity?: number;
	readonly reason: string;
}

export interface ConsolidationSupersedeAction {
	readonly targetFile: string;
	readonly newName: string;
	readonly newBody: string;
	readonly reason: string;
	readonly hasNewerTemporalPrecedence?: boolean;
}

export interface ConsolidationConflict {
	readonly files: readonly string[];
	readonly reason: string;
	readonly conflictWithId?: string;
	readonly riskReason?: MemoryRiskReason;
}

export interface ConsolidationCorePromotion {
	readonly sourceFile: string;
	readonly category: string;
	readonly text: string;
}

export interface StrictConsolidationPlan {
	readonly merges?: readonly ConsolidationMergeAction[];
	readonly supersedes?: readonly ConsolidationSupersedeAction[];
	readonly conflicts?: readonly ConsolidationConflict[];
	readonly corePromotions?: readonly ConsolidationCorePromotion[];
}

export type SleepSemanticConsolidatorFn = (
	snapshot: SleepReadOnlySnapshot,
) => Promise<StrictConsolidationPlan>;

export interface SleepAutoAppliedRecord {
	readonly kind: "merge" | "supersede";
	readonly affectedFiles: readonly string[];
	readonly archiveIds: readonly string[];
	readonly revisionIds: readonly number[];
	readonly summary: string;
}

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isValidFile = (v: unknown, files: ReadonlySet<string>): v is string =>
	isNonEmptyString(v) && files.has(v);

function assertValidWrite(name: string, body: string, description?: string): void {
	const check = validateMemoryWrite({ name, body, ...(description ? { description } : {}) });
	if (!check.ok) throw new Error(check.reason);
}

function asArray(raw: unknown, field: string): unknown[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) throw new Error(`Invalid consolidation plan: ${field} must be an array`);
	return raw;
}

function asObj(item: unknown, label: string): Record<string, unknown> {
	if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`Invalid ${label}`);
	return item as Record<string, unknown>;
}

function validateMerges(raw: unknown, files: ReadonlySet<string>): ConsolidationMergeAction[] {
	return asArray(raw, "merges").map((item) => {
		const m = asObj(item, "merge action");
		if (
			!isValidFile(m.primaryFile, files) ||
			!Array.isArray(m.secondaryFiles) ||
			m.secondaryFiles.length === 0 ||
			new Set(m.secondaryFiles).size !== m.secondaryFiles.length ||
			!m.secondaryFiles.every((f) => isValidFile(f, files) && f !== m.primaryFile) ||
			!isNonEmptyString(m.mergedName) ||
			!isNonEmptyString(m.mergedBody) ||
			!isNonEmptyString(m.reason)
		) {
			throw new Error("Invalid merge action fields or unknown file reference");
		}
		if (
			m.similarity !== undefined &&
			(typeof m.similarity !== "number" ||
				!Number.isFinite(m.similarity) ||
				m.similarity < 0 ||
				m.similarity > 1)
		) {
			throw new Error("Invalid merge action similarity score");
		}
		assertValidWrite(m.mergedName, m.mergedBody, m.reason);
		return {
			primaryFile: m.primaryFile,
			secondaryFiles: m.secondaryFiles as string[],
			mergedName: m.mergedName.trim(),
			mergedBody: m.mergedBody.trim(),
			...(typeof m.similarity === "number" ? { similarity: m.similarity } : {}),
			reason: m.reason.trim(),
		};
	});
}

function validateSupersedes(raw: unknown, files: ReadonlySet<string>): ConsolidationSupersedeAction[] {
	return asArray(raw, "supersedes").map((item) => {
		const s = asObj(item, "supersede action");
		if (
			!isValidFile(s.targetFile, files) ||
			!isNonEmptyString(s.newName) ||
			!isNonEmptyString(s.newBody) ||
			!isNonEmptyString(s.reason)
		) {
			throw new Error("Invalid supersede action fields or unknown file reference");
		}
		assertValidWrite(s.newName, s.newBody, s.reason);
		return {
			targetFile: s.targetFile,
			newName: s.newName.trim(),
			newBody: s.newBody.trim(),
			reason: s.reason.trim(),
			...(typeof s.hasNewerTemporalPrecedence === "boolean"
				? { hasNewerTemporalPrecedence: s.hasNewerTemporalPrecedence }
				: {}),
		};
	});
}

function validateConflicts(raw: unknown, files: ReadonlySet<string>): ConsolidationConflict[] {
	return asArray(raw, "conflicts").map((item) => {
		const c = asObj(item, "conflict item");
		if (
			!Array.isArray(c.files) ||
			c.files.length === 0 ||
			!c.files.every((f) => isValidFile(f, files)) ||
			!isNonEmptyString(c.reason)
		) {
			throw new Error("Invalid conflict item fields");
		}
		assertValidWrite("conflict", c.reason);
		return {
			files: c.files as string[],
			reason: c.reason.trim(),
			...(isNonEmptyString(c.conflictWithId) ? { conflictWithId: c.conflictWithId.trim() } : {}),
		};
	});
}

function validateCorePromotions(raw: unknown, files: ReadonlySet<string>): ConsolidationCorePromotion[] {
	return asArray(raw, "corePromotions").map((item) => {
		const p = asObj(item, "corePromotion item");
		if (!isValidFile(p.sourceFile, files) || !isNonEmptyString(p.category) || !isNonEmptyString(p.text)) {
			throw new Error("Invalid corePromotion fields");
		}
		assertValidWrite(p.category, p.text);
		return { sourceFile: p.sourceFile, category: p.category.trim(), text: p.text.trim() };
	});
}

/** Strict runtime validator for Reply-Only consolidation plans (rejects malformed/unsafe output). */
export function validateConsolidationPlan(
	raw: unknown,
	validFiles: ReadonlySet<string>,
): StrictConsolidationPlan {
	const obj = asObj(raw, "consolidation plan");
	const allowed = new Set(["merges", "supersedes", "conflicts", "corePromotions"]);
	for (const key of Object.keys(obj)) {
		if (!allowed.has(key)) throw new Error(`Invalid consolidation plan: unexpected key "${key}"`);
	}
	return {
		merges: validateMerges(obj.merges, validFiles),
		supersedes: validateSupersedes(obj.supersedes, validFiles),
		conflicts: validateConflicts(obj.conflicts, validFiles),
		corePromotions: validateCorePromotions(obj.corePromotions, validFiles),
	};
}
