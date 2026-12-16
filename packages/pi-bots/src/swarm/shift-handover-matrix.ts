/**
 * Four-endpoint cross-vendor model-switch certification matrix and 64-char toolCallId
 * truncation collision detector (Pi 1.10.0 cross-vendor safety guards).
 */

export const ENDPOINT_APIS = [
	"anthropic-messages",
	"openai-responses",
	"google-interactions",
	"openai-compatible-qwen",
] as const;

export type EndpointApiKind = (typeof ENDPOINT_APIS)[number];

export interface EndpointProfile {
	readonly api: EndpointApiKind;
	readonly vendorLabel: string;
	readonly providerFamily: "anthropic" | "openai" | "google" | "qwen";
	/** Maximum allowed toolCallId length before provider-side truncation, or null when unbounded. */
	readonly maxToolCallIdLength: number | null;
	/** Regex for characters replaced with "_" by provider adapter before truncation, if any. */
	readonly toolCallIdSanitizePattern: RegExp | null;
	/** Whether provider adapter passes a toolCallId normalizer (google-interactions does not). */
	readonly normalizesToolCallId: boolean;
	/** Whether cross-model transform strips thinking blocks on model switch. */
	readonly stripsThinkingOnSwitch: boolean;
	/** Whether endpoint carries Gemini thoughtSignature metadata that must not leak across shifts. */
	readonly hasThoughtSignature: boolean;
}

export const ENDPOINT_PROFILES: Readonly<Record<EndpointApiKind, EndpointProfile>> = {
	"anthropic-messages": {
		api: "anthropic-messages",
		vendorLabel: "Claude (Anthropic Messages)",
		providerFamily: "anthropic",
		maxToolCallIdLength: 64,
		toolCallIdSanitizePattern: /[^a-zA-Z0-9_-]/g,
		normalizesToolCallId: true,
		stripsThinkingOnSwitch: true,
		hasThoughtSignature: false,
	},
	"openai-responses": {
		api: "openai-responses",
		vendorLabel: "OpenAI Responses",
		providerFamily: "openai",
		maxToolCallIdLength: null,
		toolCallIdSanitizePattern: null,
		normalizesToolCallId: true,
		stripsThinkingOnSwitch: true,
		hasThoughtSignature: false,
	},
	"google-interactions": {
		api: "google-interactions",
		vendorLabel: "Gemini (Google Interactions)",
		providerFamily: "google",
		maxToolCallIdLength: null,
		toolCallIdSanitizePattern: null,
		normalizesToolCallId: false,
		stripsThinkingOnSwitch: true,
		hasThoughtSignature: true,
	},
	"openai-compatible-qwen": {
		api: "openai-compatible-qwen",
		vendorLabel: "Qwen (OpenAI-Compatible)",
		providerFamily: "qwen",
		maxToolCallIdLength: null,
		toolCallIdSanitizePattern: null,
		normalizesToolCallId: true,
		stripsThinkingOnSwitch: true,
		hasThoughtSignature: false,
	},
};

export interface ModelCapabilityDescriptor {
	readonly provider: string;
	readonly api: EndpointApiKind;
	readonly id: string;
	readonly family?: string;
	readonly input: readonly string[];
}

export type ShiftHandoverErrorCode =
	| "SESSION_NOT_QUIESCENT"
	| "VISION_CAPABILITY_REQUIRED"
	| "DUPLICATE_OPERATION_ID"
	| "TAINT_WASHING_FORBIDDEN"
	| "TOOL_CALL_ID_COLLISION_REQUIRES_SHIFT_HANDOVER"
	| "IN_PLACE_SET_MODEL_NOT_CERTIFIED"
	| "SET_MODEL_PERSIST_FORBIDDEN"
	| "SET_MODEL_REJECTED";

export class ShiftHandoverError extends Error {
	readonly code: ShiftHandoverErrorCode;
	readonly details?: Readonly<Record<string, unknown>>;
	constructor(code: ShiftHandoverErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
		super(`[${code}] ${message}`);
		this.name = "ShiftHandoverError";
		this.code = code;
		this.details = details;
	}
}

export interface QuiescenceState {
	readonly isStreaming: boolean;
	readonly pendingToolCalls: number;
	readonly inFlightOperationIds?: readonly string[];
	readonly toolCallIds?: readonly string[];
}

export interface ShiftTaintInput {
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
	readonly requestedTainted?: boolean;
}

export interface ToolCallIdCollisionGroup {
	readonly truncatedId: string;
	readonly originalIds: readonly string[];
}

export interface ToolCallIdCollisionReport {
	readonly targetApi: EndpointApiKind;
	readonly targetMaxLength: number | null;
	readonly totalIds: number;
	readonly truncatedCount: number;
	readonly hasCollision: boolean;
	readonly collisions: readonly ToolCallIdCollisionGroup[];
}

export interface EndpointMatrixEntry {
	readonly fromApi: EndpointApiKind;
	readonly toApi: EndpointApiKind;
	readonly crossVendor: boolean;
	readonly shiftHandoverSupported: true;
	readonly inPlaceCertifiedSameFamily: boolean;
	readonly dropsThinking: boolean;
	readonly dropsThoughtSignature: boolean;
	readonly truncatesToolCallIdTo64: boolean;
}

export interface ModelSwitchMatrixDecision {
	readonly fromApi: EndpointApiKind;
	readonly toApi: EndpointApiKind;
	readonly sameProvider: boolean;
	readonly sameFamily: boolean;
	readonly shiftHandoverSupported: true;
	readonly inPlaceSetModelCertified: boolean;
	readonly recommendedMode: "in_place_set_model" | "shift_handover";
	readonly collisionReport: ToolCallIdCollisionReport;
	readonly risks: readonly string[];
}

export function isEndpointApiKind(value: unknown): value is EndpointApiKind {
	return typeof value === "string" && (ENDPOINT_APIS as readonly string[]).includes(value);
}

function requireEndpointProfile(api: EndpointApiKind): EndpointProfile {
	if (!isEndpointApiKind(api)) throw new Error(`Unsupported endpoint API: ${String(api)}`);
	return ENDPOINT_PROFILES[api];
}

export function normalizeToolCallIdForTarget(toolCallId: string, targetApi: EndpointApiKind): string {
	const profile = requireEndpointProfile(targetApi);
	const sanitized = profile.toolCallIdSanitizePattern
		? toolCallId.replace(profile.toolCallIdSanitizePattern, "_")
		: toolCallId;
	return profile.maxToolCallIdLength !== null ? sanitized.slice(0, profile.maxToolCallIdLength) : sanitized;
}

/**
 * Detects whether parallel/long toolCallIds would collide after provider-side normalization
 * and length truncation (e.g. Anthropic Messages 64-char limit on OpenAI Responses fc_/call_ IDs).
 */
export function detectToolCallIdTruncationCollisions(
	toolCallIds: readonly string[],
	targetApi: EndpointApiKind,
): ToolCallIdCollisionReport {
	const profile = requireEndpointProfile(targetApi);
	const maxLen = profile.maxToolCallIdLength;
	if (maxLen === null || toolCallIds.length === 0) {
		return {
			targetApi,
			targetMaxLength: maxLen,
			totalIds: toolCallIds.length,
			truncatedCount: 0,
			hasCollision: false,
			collisions: [],
		};
	}

	const buckets = new Map<string, Set<string>>();
	let truncatedCount = 0;
	for (const rawId of toolCallIds) {
		if (rawId.length > maxLen) truncatedCount += 1;
		const normalized = normalizeToolCallIdForTarget(rawId, targetApi);
		let originals = buckets.get(normalized);
		if (!originals) {
			originals = new Set<string>();
			buckets.set(normalized, originals);
		}
		originals.add(rawId);
	}

	const collisions: ToolCallIdCollisionGroup[] = [];
	for (const [truncatedId, originals] of buckets) {
		if (originals.size > 1) {
			collisions.push({ truncatedId, originalIds: [...originals].sort() });
		}
	}
	collisions.sort((a, b) => a.truncatedId.localeCompare(b.truncatedId));

	return {
		targetApi,
		targetMaxLength: maxLen,
		totalIds: toolCallIds.length,
		truncatedCount,
		hasCollision: collisions.length > 0,
		collisions,
	};
}

function inferModelFamily(model: ModelCapabilityDescriptor): string {
	if (model.family?.trim()) return model.family.trim().toLowerCase();
	const id = model.id.trim().toLowerCase();
	const parts = id.split(/[-_/:]/).filter(Boolean);
	return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : id;
}

export function evaluateModelSwitchMatrix(
	fromModel: ModelCapabilityDescriptor,
	toModel: ModelCapabilityDescriptor,
	toolCallIds: readonly string[] = [],
): ModelSwitchMatrixDecision {
	const fromProfile = requireEndpointProfile(fromModel.api);
	const toProfile = requireEndpointProfile(toModel.api);
	const sameProvider =
		fromModel.provider.trim().toLowerCase() === toModel.provider.trim().toLowerCase() &&
		fromModel.api === toModel.api;
	const sameId = sameProvider && fromModel.id === toModel.id;
	const sameFamily = sameProvider && (sameId || inferModelFamily(fromModel) === inferModelFamily(toModel));
	const collisionReport = detectToolCallIdTruncationCollisions(toolCallIds, toModel.api);

	const risks: string[] = [];
	if (!sameId) risks.push("thinking_blocks_dropped");
	if (fromProfile.hasThoughtSignature && !sameId) risks.push("gemini_thought_signature_dropped");
	if (!fromProfile.normalizesToolCallId && toProfile.maxToolCallIdLength !== null) {
		risks.push("unnormalized_long_tool_call_id");
	}
	if (collisionReport.hasCollision) risks.push("tool_call_id_64_char_collision");
	if (!sameProvider) risks.push("cross_vendor_switch");

	const inPlaceSetModelCertified = sameProvider && sameFamily && !collisionReport.hasCollision;
	return {
		fromApi: fromModel.api,
		toApi: toModel.api,
		sameProvider,
		sameFamily,
		shiftHandoverSupported: true,
		inPlaceSetModelCertified,
		recommendedMode: inPlaceSetModelCertified ? "in_place_set_model" : "shift_handover",
		collisionReport,
		risks,
	};
}

/** Returns the complete 4x4 (16-cell) endpoint compatibility matrix. */
export function getFullEndpointMatrix(): readonly EndpointMatrixEntry[] {
	const entries: EndpointMatrixEntry[] = [];
	for (const fromApi of ENDPOINT_APIS) {
		for (const toApi of ENDPOINT_APIS) {
			const crossVendor = fromApi !== toApi;
			entries.push({
				fromApi,
				toApi,
				crossVendor,
				shiftHandoverSupported: true,
				inPlaceCertifiedSameFamily: !crossVendor,
				dropsThinking: true,
				dropsThoughtSignature: ENDPOINT_PROFILES[fromApi].hasThoughtSignature,
				truncatesToolCallIdTo64: ENDPOINT_PROFILES[toApi].maxToolCallIdLength === 64,
			});
		}
	}
	return entries;
}
