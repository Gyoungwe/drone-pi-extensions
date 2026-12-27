/**
 * Risk-routed auto-application of extracted conversation observations (PM-474 Data-before-Index).
 */

import { randomUUID } from "node:crypto";
import { CORE_PROFILE_FILE, type CoreProfileItem, readCoreProfile } from "./core-profile.js";
import { isEntryFile, type MemoryType, memorySlug } from "./entries.js";
import { saveMemoryDataBeforeIndex } from "./extraction-state.js";
import { validateMemoryWrite } from "./guard.js";
import type { MemoryLayer, MemoryLocation } from "./locations.js";
import { overlapsLockedRuleText } from "./locked-overlap.js";
import { cleanObservationText } from "./proposal-meta.js";
import { classifyMemoryMutationRisk, type MemoryPolicyMode, type MemoryRiskDecision } from "./risk-router.js";
import { MAIN_SESSION_AUTHOR, openMemoryLayer, supersedeMemoryEntry } from "./store.js";

export { overlapsLockedRuleText };
export const MEMORY_ACTIVITY_TOPIC = "pi-core:memory.activity.v1" as const;
export const MEMORY_CONFLICT_TOPIC = "drone:memory-conflict/v1" as const;
const MAX_CONFLICT_TEXT_CHARS = 500;

export interface MemoryAutoActivityEvent {
	readonly v: 1;
	readonly summary: string;
	readonly affectedFiles: readonly string[];
	readonly archiveIds: readonly string[];
	readonly undoGroupId: string;
	readonly riskTier: "L1_AUTO" | "L2_AUTO_ARCHIVE";
	readonly origin: "auto_chat";
	readonly layer: MemoryLayer;
	readonly sessionId: string;
	readonly projectCwd: string;
	readonly revisionIds: readonly number[];
}

export type MemoryConflictLayer = MemoryLayer | "core_profile";

export interface ObservationConflictInfo {
	readonly layer: MemoryConflictLayer;
	readonly coreLayer?: MemoryLayer;
	readonly reason: MemoryRiskDecision["reason"];
	readonly existingId?: string;
	readonly existingFile?: string;
	readonly existingCategory?: string;
	readonly existingText?: string;
	readonly existingLocked: boolean;
}

export interface MemoryConflictEvent {
	readonly v: 1;
	readonly layer: MemoryConflictLayer;
	readonly projectCwd?: string;
	readonly reason: MemoryRiskDecision["reason"];
	readonly existingId?: string;
	readonly existingFile?: string;
	readonly existingText?: string;
	readonly existingLocked: boolean;
	readonly candidateText: string;
	readonly candidateOrigin: "observation";
	readonly candidateMeta: {
		readonly title: string;
		readonly type: MemoryType;
		readonly category?: string;
		readonly traceId: string;
		readonly gateTraceId?: string;
		readonly sessionId: string;
	};
}

export interface ObservationDraftLike {
	readonly suggestedTitle: string;
	readonly suggestedContent: string;
	readonly suggestedType: MemoryType;
	readonly suggestedLayer: MemoryLayer;
	readonly userQuote?: string;
}

export type RouteObservationResult =
	| { readonly outcome: "rejected" }
	| {
			readonly outcome: "confirm";
			readonly decision: MemoryRiskDecision;
			readonly conflict: ObservationConflictInfo;
	  }
	| { readonly outcome: "applied"; readonly activity: MemoryAutoActivityEvent };

export function isReportableMemoryConflict(conflict: ObservationConflictInfo): boolean {
	return (
		conflict.existingLocked ||
		conflict.reason === "touches_locked_rule" ||
		conflict.reason === "contradicts_high_confidence_rule"
	);
}

function findLockedCoreConflict(
	candidateText: string,
	projectCwd: string,
	globalDir: string | null,
): { readonly layer: MemoryLayer; readonly item: CoreProfileItem } | undefined {
	const scopes: readonly { readonly layer: MemoryLayer; readonly location: MemoryLocation }[] = [
		{ layer: "project", location: { layer: "project", projectPath: projectCwd, globalDir } },
		{ layer: "global", location: { layer: "global", projectPath: projectCwd, globalDir } },
	];
	for (const { layer, location } of scopes) {
		const doc = readCoreProfile(location);
		for (const item of doc.items) {
			if (item.locked && overlapsLockedRuleText(candidateText, item.text)) {
				return { layer, item };
			}
		}
	}
	return undefined;
}

function sanitizeConflictFile(file: string | undefined): string | undefined {
	if (!file) return undefined;
	const normalized = file.normalize("NFC");
	return isEntryFile(normalized) || normalized === CORE_PROFILE_FILE ? normalized : undefined;
}

export function buildObservationConflictEvent(params: {
	readonly conflict: ObservationConflictInfo;
	readonly projectCwd: string;
	readonly sessionId: string;
	readonly traceId: string;
	readonly gateTraceId?: string;
	readonly draft: ObservationDraftLike;
}): MemoryConflictEvent {
	const { conflict, draft } = params;
	const safeExisting = conflict.existingText
		? cleanObservationText(conflict.existingText).slice(0, MAX_CONFLICT_TEXT_CHARS)
		: undefined;
	const safeCandidate = cleanObservationText(`${draft.suggestedTitle}: ${draft.suggestedContent}`).slice(
		0,
		MAX_CONFLICT_TEXT_CHARS,
	);
	const safeExistingFile = sanitizeConflictFile(conflict.existingFile);
	const includeProjectCwd =
		conflict.layer === "project" || (conflict.layer === "core_profile" && conflict.coreLayer === "project");
	return {
		v: 1,
		layer: conflict.layer,
		...(includeProjectCwd && params.projectCwd ? { projectCwd: params.projectCwd } : {}),
		reason: conflict.reason,
		...(conflict.existingId ? { existingId: conflict.existingId } : {}),
		...(safeExistingFile ? { existingFile: safeExistingFile } : {}),
		...(safeExisting ? { existingText: safeExisting } : {}),
		existingLocked: conflict.existingLocked,
		candidateText: safeCandidate,
		candidateOrigin: "observation",
		candidateMeta: {
			title: draft.suggestedTitle,
			type: draft.suggestedType,
			...(conflict.existingCategory ? { category: conflict.existingCategory } : {}),
			traceId: params.traceId,
			...(params.gateTraceId ? { gateTraceId: params.gateTraceId } : {}),
			sessionId: params.sessionId,
		},
	};
}

export function buildObservationProposalData(params: {
	readonly traceId: string;
	readonly gateTraceId?: string;
	readonly draft: ObservationDraftLike & { readonly resolutionKey: string; readonly userQuote?: string };
	readonly sessionId: string;
	readonly projectCwd: string;
	readonly decision: MemoryRiskDecision;
}) {
	const { draft, decision } = params;
	return {
		v: 1 as const,
		traceId: params.traceId,
		gateTraceId: params.gateTraceId,
		suggestedTitle: draft.suggestedTitle,
		suggestedContent: draft.suggestedContent,
		suggestedType: draft.suggestedType,
		suggestedLayer: draft.suggestedLayer,
		resolutionKey: draft.resolutionKey,
		basis: "user-stated" as const,
		userQuote: draft.userQuote,
		sourceSessionId: params.sessionId,
		sourceProjectCwd: params.projectCwd,
		riskReason: decision.reason,
		...(decision.conflictWithId ? { conflictWithId: decision.conflictWithId } : {}),
	};
}

async function persistAutoDraft(
	location: { readonly layer: MemoryLayer; readonly projectPath: string; readonly globalDir: string | null },
	store: ReturnType<typeof openMemoryLayer>,
	draft: ObservationDraftLike,
	tier: "L1_AUTO" | "L2_AUTO_ARCHIVE",
	matchedFile: string | undefined,
	undoGroupId: string,
) {
	const archiveIds: string[] = [];
	const applied = await saveMemoryDataBeforeIndex(() => {
		if (tier === "L2_AUTO_ARCHIVE" && matchedFile) {
			const sup = supersedeMemoryEntry(location, MAIN_SESSION_AUTHOR, matchedFile, {
				type: draft.suggestedType,
				name: draft.suggestedTitle,
				body: draft.suggestedContent,
				claim: "judgment",
				origin: "auto_chat",
				undoGroupId,
			});
			archiveIds.push(sup.archiveId);
			return {
				v: 1,
				action: "save",
				layer: location.layer,
				file: sup.file,
				actor: MAIN_SESSION_AUTHOR,
				claim: "judgment",
				revisionId: sup.revisionId,
				hash: null,
				archiveId: sup.archiveId,
			};
		}
		const saved = store.save(MAIN_SESSION_AUTHOR, {
			type: draft.suggestedType,
			name: draft.suggestedTitle,
			body: draft.suggestedContent,
			claim: "judgment",
			origin: "auto_chat",
			undoGroupId,
		});
		if (saved.archiveId) archiveIds.push(saved.archiveId);
		return saved;
	});
	return { applied, archiveIds };
}

function buildLockedCoreConfirm(lockedCore: {
	readonly layer: MemoryLayer;
	readonly item: CoreProfileItem;
}): Extract<RouteObservationResult, { readonly outcome: "confirm" }> {
	const decision = classifyMemoryMutationRisk({
		kind: "supersede_pref",
		policyMode: "auto_reversible",
		targets: [{ file: CORE_PROFILE_FILE, id: lockedCore.item.id, locked: true }],
		conflictWithId: lockedCore.item.id,
	});
	return {
		outcome: "confirm",
		decision,
		conflict: {
			layer: "core_profile",
			coreLayer: lockedCore.layer,
			reason: decision.reason,
			existingId: lockedCore.item.id,
			existingFile: CORE_PROFILE_FILE,
			existingCategory: lockedCore.item.category,
			existingText: lockedCore.item.text,
			existingLocked: true,
		},
	};
}

function buildLayer1Confirm(
	layer: MemoryLayer,
	decision: MemoryRiskDecision,
	matches: ReturnType<ReturnType<typeof openMemoryLayer>["list"]>,
	externallyEdited: ReturnType<ReturnType<typeof openMemoryLayer>["list"]>[number] | undefined,
	primaryMatch: ReturnType<ReturnType<typeof openMemoryLayer>["list"]>[number] | undefined,
): Extract<RouteObservationResult, { readonly outcome: "confirm" }> {
	const lockedMatch = matches.find((e) => e.locked);
	const conflictTarget = lockedMatch ?? externallyEdited ?? primaryMatch;
	return {
		outcome: "confirm",
		decision,
		conflict: {
			layer,
			reason: decision.reason,
			...(decision.conflictWithId ? { existingId: decision.conflictWithId } : {}),
			...(conflictTarget
				? {
						existingFile: conflictTarget.file,
						existingText: conflictTarget.body.trim() || conflictTarget.name,
					}
				: {}),
			existingLocked: Boolean(lockedMatch),
		},
	};
}

export async function routeAndApplyObservationDraft(params: {
	readonly draft: ObservationDraftLike;
	readonly writableLayers: readonly MemoryLayer[];
	readonly projectCwd: string;
	readonly globalDir: string | null;
	readonly sessionId: string;
	readonly policyMode: MemoryPolicyMode;
}): Promise<RouteObservationResult> {
	const check = validateMemoryWrite({
		name: params.draft.suggestedTitle,
		body: params.draft.suggestedContent,
	});
	if (!check.ok) return { outcome: "rejected" };
	const layer = params.writableLayers.includes(params.draft.suggestedLayer)
		? params.draft.suggestedLayer
		: params.writableLayers[0];
	const candidateText = [params.draft.suggestedTitle, params.draft.suggestedContent, params.draft.userQuote]
		.filter(Boolean)
		.join("\n");
	const lockedCore = findLockedCoreConflict(candidateText, params.projectCwd, params.globalDir);
	if (lockedCore) return buildLockedCoreConfirm(lockedCore);
	const location = { layer, projectPath: params.projectCwd, globalDir: params.globalDir };
	const store = openMemoryLayer(location);
	const slug = memorySlug(params.draft.suggestedTitle);
	const expectedFile = `${params.draft.suggestedType}_${slug}.md`;
	const matches = store
		.list()
		.filter(
			(e) =>
				e.file === expectedFile || (e.type === params.draft.suggestedType && memorySlug(e.name) === slug),
		);
	const externallyEdited = matches.find((e) => e.externallyModified);
	const primaryMatch = matches.find((e) => e.file === expectedFile) ?? matches[0];
	const decision = classifyMemoryMutationRisk({
		kind: matches.length > 0 ? "supersede_pref" : "new_fact_or_pref",
		policyMode: params.policyMode,
		targets: matches.map((e) => ({ file: e.file, locked: e.locked })),
		...(externallyEdited
			? {
					contradictsHighConfidenceRule: true,
					hasNewerTemporalPrecedence: false,
					conflictWithId: externallyEdited.file,
				}
			: {}),
	});
	if (decision.tier === "L3_CONFIRM") {
		return buildLayer1Confirm(layer, decision, matches, externallyEdited, primaryMatch);
	}

	const undoGroupId = `ug_chat_${randomUUID().slice(0, 12)}`;
	const { applied, archiveIds } = await persistAutoDraft(
		location,
		store,
		params.draft,
		decision.tier,
		primaryMatch?.file,
		undoGroupId,
	);
	return {
		outcome: "applied",
		activity: {
			v: 1,
			summary: params.draft.suggestedTitle.slice(0, 120),
			affectedFiles: [applied.change.file],
			archiveIds,
			undoGroupId,
			riskTier: decision.tier,
			origin: "auto_chat",
			layer,
			sessionId: params.sessionId,
			projectCwd: params.projectCwd,
			revisionIds: [applied.change.revisionId],
		},
	};
}
