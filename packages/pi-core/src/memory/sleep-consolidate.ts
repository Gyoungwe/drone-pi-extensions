/**
 * Risk-routed execution of Reply-Only sleep consolidation plans (PM-508 atomic apply).
 */

import { MEMORY_TYPES, type MemoryFile } from "./entries.js";
import type { MemoryLocation } from "./locations.js";
import { classifyMemoryMutationRisk, type MemoryPolicyMode } from "./risk-router.js";
import {
	type ConsolidationConflict,
	type ConsolidationMergeAction,
	type ConsolidationSupersedeAction,
	type SleepAutoAppliedRecord,
	type SleepReadOnlySnapshot,
	type SleepSemanticConsolidatorFn,
	type StrictConsolidationPlan,
	validateConsolidationPlan,
} from "./sleep-consolidate-plan.js";
import { applyMergeProposalAtomic, type MergeVectorWriter, SleepMergeError } from "./sleep-merge.js";
import { makeSleepMergeProposal, type SleepMergeProposal } from "./sleep-schedule.js";
import { SLEEP_HYGIENE_AUTHOR, supersedeMemoryEntry } from "./store.js";

export {
	type ConsolidationConflict,
	type ConsolidationCorePromotion,
	type ConsolidationMergeAction,
	type ConsolidationSupersedeAction,
	type SleepAutoAppliedRecord,
	type SleepReadOnlyEntrySnapshot,
	type SleepReadOnlySnapshot,
	type SleepSemanticConsolidatorFn,
	type StrictConsolidationPlan,
	validateConsolidationPlan,
} from "./sleep-consolidate-plan.js";

export function buildSleepReadOnlySnapshot(
	layer: MemoryLocation["layer"],
	entries: readonly MemoryFile[],
): SleepReadOnlySnapshot {
	return {
		untrustedData: true,
		layer,
		entries: entries.map((e) => ({
			file: e.file,
			name: e.name,
			type: e.type,
			body: e.body,
			locked: e.locked === true,
			...(e.savedAt ? { savedAt: e.savedAt } : {}),
			...(e.sentAt ? { sentAt: e.sentAt } : {}),
		})),
	};
}

function buildProposalFromMerge(
	merge: ConsolidationMergeAction,
	members: readonly MemoryFile[],
	location: MemoryLocation,
): SleepMergeProposal {
	const sim = merge.similarity ?? 0;
	const base = makeSleepMergeProposal(
		"layer3",
		location.layer,
		members[0],
		members,
		sim,
		sim,
		merge.reason,
		location.projectPath,
	);
	return {
		...base,
		mergedEntry: { ...base.mergedEntry, name: merge.mergedName, body: merge.mergedBody },
	};
}

async function applyMergeProposals(
	proposals: readonly SleepMergeProposal[],
	byFile: ReadonlyMap<string, MemoryFile>,
	consumed: Set<string>,
	opts: {
		readonly location: MemoryLocation;
		readonly policyMode?: MemoryPolicyMode;
		readonly undoGroupId: string;
		readonly vectorWriter?: MergeVectorWriter;
	},
	autoApplied: SleepAutoAppliedRecord[],
	conflicts: ConsolidationConflict[],
): Promise<void> {
	for (const proposal of proposals) {
		const files = [proposal.primaryFile, ...proposal.secondaryFiles];
		if (files.some((f) => consumed.has(f))) continue;
		const decision = classifyMemoryMutationRisk({
			kind: "near_duplicate_merge",
			policyMode: opts.policyMode,
			targets: files.map((f) => ({ file: f, locked: byFile.get(f)?.locked === true })),
			similarity: proposal.minSimilarity,
		});
		if (decision.tier === "L3_CONFIRM") {
			conflicts.push({
				files,
				reason: proposal.reason,
				conflictWithId: decision.conflictWithId,
				riskReason: decision.reason,
			});
			continue;
		}
		let applied: Awaited<ReturnType<typeof applyMergeProposalAtomic>>;
		try {
			applied = await applyMergeProposalAtomic({
				location: opts.location,
				proposal,
				undoGroupId: opts.undoGroupId,
				vectorWriter: opts.vectorWriter,
			});
		} catch (error) {
			if (error instanceof SleepMergeError && error.code === "LOCKED_SOURCE") {
				conflicts.push({
					files,
					reason: proposal.reason,
					conflictWithId: proposal.primaryFile,
					riskReason: "touches_locked_rule",
				});
				continue;
			}
			throw error;
		}
		for (const f of files) consumed.add(f);
		autoApplied.push({
			kind: "merge",
			affectedFiles: [...applied.mergedFiles, ...applied.archivedFiles],
			archiveIds: applied.archiveIds,
			revisionIds: applied.revisionIds,
			summary: proposal.reason,
		});
	}
}

function applySupersedes(
	supersedes: readonly ConsolidationSupersedeAction[],
	byFile: ReadonlyMap<string, MemoryFile>,
	consumed: Set<string>,
	opts: {
		readonly location: MemoryLocation;
		readonly policyMode?: MemoryPolicyMode;
		readonly undoGroupId: string;
	},
	autoApplied: SleepAutoAppliedRecord[],
	conflicts: ConsolidationConflict[],
): void {
	for (const sup of supersedes) {
		if (consumed.has(sup.targetFile)) continue;
		const existing = byFile.get(sup.targetFile);
		if (!existing || !MEMORY_TYPES.includes(existing.type)) continue;
		const decision = classifyMemoryMutationRisk({
			kind: "supersede_pref",
			policyMode: opts.policyMode,
			targets: [{ file: existing.file, locked: existing.locked === true }],
			contradictsHighConfidenceRule: sup.hasNewerTemporalPrecedence === false,
			hasNewerTemporalPrecedence: sup.hasNewerTemporalPrecedence ?? true,
		});
		if (decision.tier === "L3_CONFIRM") {
			conflicts.push({
				files: [sup.targetFile],
				reason: sup.reason,
				conflictWithId: decision.conflictWithId,
				riskReason: decision.reason,
			});
			continue;
		}
		let res: ReturnType<typeof supersedeMemoryEntry>;
		try {
			res = supersedeMemoryEntry(opts.location, SLEEP_HYGIENE_AUTHOR, sup.targetFile, {
				type: existing.type,
				name: sup.newName,
				body: sup.newBody,
				origin: "sleep_tidy",
				undoGroupId: opts.undoGroupId,
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (/locked by the user|changed by hand/i.test(msg)) {
				conflicts.push({
					files: [sup.targetFile],
					reason: sup.reason,
					conflictWithId: sup.targetFile,
					riskReason: /locked by the user/i.test(msg)
						? "touches_locked_rule"
						: "contradicts_high_confidence_rule",
				});
				continue;
			}
			throw error;
		}
		consumed.add(sup.targetFile);
		autoApplied.push({
			kind: "supersede",
			affectedFiles: [res.file],
			archiveIds: [res.archiveId],
			revisionIds: [res.revisionId],
			summary: sup.reason,
		});
	}
}

export async function applyRiskRoutedSleepPlan(params: {
	readonly location: MemoryLocation;
	readonly entries: readonly MemoryFile[];
	readonly proposals: readonly SleepMergeProposal[];
	readonly plan?: StrictConsolidationPlan;
	readonly policyMode?: MemoryPolicyMode;
	readonly undoGroupId: string;
	readonly vectorWriter?: MergeVectorWriter;
}): Promise<{ readonly autoApplied: SleepAutoAppliedRecord[]; readonly conflicts: ConsolidationConflict[] }> {
	const byFile = new Map(params.entries.map((e) => [e.file, e]));
	const autoApplied: SleepAutoAppliedRecord[] = [];
	const conflicts: ConsolidationConflict[] = [...(params.plan?.conflicts ?? [])];
	const consumed = new Set<string>();
	const allProposals: SleepMergeProposal[] = [...params.proposals];
	for (const merge of params.plan?.merges ?? []) {
		const members = [merge.primaryFile, ...merge.secondaryFiles]
			.map((f) => byFile.get(f))
			.filter((e): e is MemoryFile => Boolean(e));
		if (members.length === 1 + merge.secondaryFiles.length) {
			allProposals.push(buildProposalFromMerge(merge, members, params.location));
		}
	}
	await applyMergeProposals(allProposals, byFile, consumed, params, autoApplied, conflicts);
	applySupersedes(params.plan?.supersedes ?? [], byFile, consumed, params, autoApplied, conflicts);
	return { autoApplied, conflicts };
}

export async function runSemanticAndRoute(params: {
	readonly postL1: readonly MemoryFile[];
	readonly proposals: readonly SleepMergeProposal[];
	readonly location: MemoryLocation;
	readonly consolidateSemantic?: SleepSemanticConsolidatorFn;
	readonly autoApply?: boolean;
	readonly policyMode?: MemoryPolicyMode;
	readonly undoGroupId: string;
	readonly vectorWriter?: MergeVectorWriter;
}) {
	const plan =
		params.consolidateSemantic && params.postL1.length > 0
			? validateConsolidationPlan(
					await params.consolidateSemantic(buildSleepReadOnlySnapshot(params.location.layer, params.postL1)),
					new Set(params.postL1.map((e) => e.file)),
				)
			: undefined;
	if (!(params.autoApply ?? Boolean(params.consolidateSemantic))) return undefined;
	return applyRiskRoutedSleepPlan({
		location: params.location,
		entries: params.postL1,
		proposals: params.proposals,
		plan,
		policyMode: params.policyMode,
		undoGroupId: params.undoGroupId,
		vectorWriter: params.vectorWriter,
	});
}

export function buildSleepActivitySummary(
	layer1: { readonly exactDuplicatesFolded: number; readonly expiredArchived: readonly string[] },
	autoApplied: readonly SleepAutoAppliedRecord[],
	conflicts: readonly ConsolidationConflict[],
): string | undefined {
	const parts = [
		layer1.exactDuplicatesFolded ? `folded ${layer1.exactDuplicatesFolded} exact dup(s)` : "",
		layer1.expiredArchived.length ? `archived ${layer1.expiredArchived.length} expired` : "",
		autoApplied.length ? `auto-applied ${autoApplied.length} consolidation(s)` : "",
		conflicts.length ? `${conflicts.length} L3 conflict(s) staged` : "",
	].filter(Boolean);
	return parts.length ? `Sleep hygiene: ${parts.join(", ")}.` : undefined;
}
