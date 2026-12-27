/**
 * Risk-routed auto-application of extracted conversation observations (PM-474 Data-before-Index).
 */

import { randomUUID } from "node:crypto";
import { type MemoryType, memorySlug } from "./entries.js";
import { saveMemoryDataBeforeIndex } from "./extraction-state.js";
import { validateMemoryWrite } from "./guard.js";
import type { MemoryLayer } from "./locations.js";
import { classifyMemoryMutationRisk, type MemoryPolicyMode, type MemoryRiskDecision } from "./risk-router.js";
import { MAIN_SESSION_AUTHOR, openMemoryLayer, supersedeMemoryEntry } from "./store.js";

export const MEMORY_ACTIVITY_TOPIC = "pi-core:memory.activity.v1" as const;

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

export interface ObservationDraftLike {
	readonly suggestedTitle: string;
	readonly suggestedContent: string;
	readonly suggestedType: MemoryType;
	readonly suggestedLayer: MemoryLayer;
}

export type RouteObservationResult =
	| { readonly outcome: "rejected" }
	| { readonly outcome: "confirm"; readonly decision: MemoryRiskDecision }
	| { readonly outcome: "applied"; readonly activity: MemoryAutoActivityEvent };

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
	if (decision.tier === "L3_CONFIRM") return { outcome: "confirm", decision };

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
