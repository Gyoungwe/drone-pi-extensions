import { type DecisionModelSettingsInput, SAFE_JEV_MODEL_RE } from "../contracts.js";
import { type DecisionStore, JEV_MODEL_ALIAS } from "./store.js";
export async function applySettingsSave(
	store: DecisionStore,
	input: DecisionModelSettingsInput,
): Promise<void> {
	if (input.selectedModel !== undefined && !SAFE_JEV_MODEL_RE.test(input.selectedModel.trim())) {
		throw new Error("Invalid Jev decision model identifier");
	}
	await store.updateSettings((current) => {
		const nextSelected =
			input.selectedModel === undefined
				? current.selectedModel
				: input.selectedModel.trim().toLowerCase() === JEV_MODEL_ALIAS
					? undefined
					: input.selectedModel.trim();
		return {
			enabled: input.enabled,
			engine: input.engine ?? current.engine ?? "typesafe-cloud",
			// New paths only via the validated importLocalLayaModel; settings may only clear it.
			localModelDir: input.localModelDir === null ? null : (current.localModelDir ?? null),
			points: input.points ?? current.points,
			corpusCaptureEnabled: input.corpusCaptureEnabled ?? current.corpusCaptureEnabled,
			...(current.resolvedModel ? { resolvedModel: current.resolvedModel } : {}),
			...(nextSelected ? { selectedModel: nextSelected } : {}),
			...(current.availableModels?.length ? { availableModels: current.availableModels } : {}),
		};
	});
}
