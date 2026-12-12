import type { DecisionFallbackReason } from "../contracts.js";

export type CorpusEngine = "laya-local" | "hosted-jev" | "rule";
export type CorpusErrorKind =
	| "timeout"
	| "budget_exhausted"
	| "parse_error"
	| "model_unavailable"
	| "aborted"
	| "unknown";

export function safeEngine(value: unknown): CorpusEngine | undefined {
	return value === "laya-local" || value === "hosted-jev" || value === "rule" ? value : undefined;
}

export function safeErrorKind(value: unknown): CorpusErrorKind | undefined {
	return value === "timeout" ||
		value === "budget_exhausted" ||
		value === "parse_error" ||
		value === "model_unavailable" ||
		value === "aborted" ||
		value === "unknown"
		? value
		: undefined;
}

export function safeReason(value: unknown): DecisionFallbackReason | undefined {
	return value === "disabled" ||
		value === "no-key" ||
		value === "local-not-installed" ||
		value === "network" ||
		value === "timeout" ||
		value === "http-error" ||
		value === "malformed" ||
		value === "low-confidence"
		? value
		: undefined;
}

export function safeDomain(value: unknown): string[] | undefined {
	const values = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
	const names = [...new Set(values.filter((item): item is string => typeof item === "string"))]
		.filter((item) => /^[a-z0-9][a-z0-9-]{0,63}$/i.test(item))
		.slice(0, 16);
	return names.length > 0 ? names : undefined;
}

export function safeConfidences(value: unknown): Record<string, number> | undefined {
	if (!isRecord(value)) return undefined;
	const entries = Object.entries(value)
		.filter(
			(entry): entry is [string, number] =>
				/^[a-z0-9_-]{1,64}$/i.test(entry[0]) &&
				typeof entry[1] === "number" &&
				Number.isFinite(entry[1]) &&
				entry[1] >= 0 &&
				entry[1] <= 1,
		)
		.slice(0, 32);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function safeLatency(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.min(1_000_000_000, Math.round(value))
		: undefined;
}

export function safeConfidence(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
