import type { CorpusEngine, CorpusErrorKind } from "./corpus-schema.js";
import type { CorpusOutcome } from "./corpus-store.js";
import { type DecisionQuestionId, isDecisionQuestionId } from "./questions.js";
import type { ExternalDecisionRecord } from "./teacher-judge.js";

const VALID_ACTIONS = new Set(["accepted", "edited", "rejected", "overridden", "ignored", "dismissed"]);
const VALID_REASONS = new Set([
	"disabled",
	"no-key",
	"local-not-installed",
	"network",
	"timeout",
	"http-error",
	"low-confidence",
]);
export const isObj = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v);
const trimStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

function parseErrorKind(value: unknown): CorpusErrorKind | undefined {
	switch (value) {
		case "timeout":
		case "budget_exhausted":
		case "parse_error":
		case "model_unavailable":
		case "aborted":
		case "unknown":
			return value;
		default:
			return undefined;
	}
}

function parseDomains(value: unknown): string[] | undefined {
	const values = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
	const domains = [...new Set(values.filter((item): item is string => typeof item === "string"))]
		.filter((item) => /^[a-z0-9][a-z0-9-]{0,63}$/i.test(item))
		.slice(0, 16);
	return domains.length > 0 ? domains : undefined;
}

export type ParsedOutcome = {
	question: DecisionQuestionId;
	traceId: string;
	outcome: Omit<CorpusOutcome, "licenseTier">;
};

function parseVerdicts(raw: Record<string, unknown>) {
	const out: Record<string, readonly [boolean | string | number, number | null]> = {};
	for (const [key, entry] of Object.entries(raw)) {
		if (!Array.isArray(entry) || entry.length !== 2) return undefined;
		const [val, conf] = entry;
		const okVal = typeof val === "boolean" || typeof val === "string" || Number.isFinite(val);
		if (!okVal || (conf !== null && !Number.isFinite(conf))) return undefined;
		out[key] = [val as boolean | string | number, conf as number | null];
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function parseCorpusEvent(raw: unknown): ExternalDecisionRecord | undefined {
	if (!isObj(raw) || raw.v !== 1 || !isObj(raw.input) || !isObj(raw.jev) || !isObj(raw.jev.verdicts)) {
		return undefined;
	}
	const traceId = trimStr(raw.traceId);
	const model = trimStr(raw.jev.model);
	if (!traceId || !model || typeof raw.question !== "string" || !isDecisionQuestionId(raw.question)) {
		return undefined;
	}
	const { source, reason } = raw.jev;
	if (
		(source !== "model" && source !== "fallback") ||
		(reason !== undefined && !VALID_REASONS.has(String(reason)))
	) {
		return undefined;
	}
	const verdicts = parseVerdicts(raw.jev.verdicts);
	if (!verdicts) return undefined;
	const rawMinConfidence = Number.isFinite(raw.rawMinConfidence)
		? (raw.rawMinConfidence as number)
		: undefined;
	const latencyMs =
		typeof raw.latencyMs === "number" && Number.isFinite(raw.latencyMs) && raw.latencyMs >= 0
			? Math.round(raw.latencyMs)
			: undefined;
	const engine: CorpusEngine =
		raw.jev.engine === "laya-local" || raw.jev.engine === "hosted-jev" || raw.jev.engine === "rule"
			? raw.jev.engine
			: model.startsWith("laya-local/")
				? "laya-local"
				: "hosted-jev";
	const rawConfidences = isObj(raw.rawConfidences)
		? Object.fromEntries(
				Object.entries(raw.rawConfidences).filter(
					(e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]),
				),
			)
		: undefined;
	const errorKind = parseErrorKind(raw.errorKind);
	const domain = parseDomains(raw.domain);
	return {
		traceId,
		question: raw.question,
		input: raw.input,
		jev: {
			model,
			engine,
			source,
			...(typeof reason === "string" ? { reason: reason as ExternalDecisionRecord["jev"]["reason"] } : {}),
			verdicts,
		},
		...(latencyMs !== undefined ? { latencyMs } : {}),
		...(rawMinConfidence !== undefined ? { rawMinConfidence } : {}),
		...(rawConfidences && Object.keys(rawConfidences).length > 0 ? { rawConfidences } : {}),
		...(errorKind ? { errorKind } : {}),
		...(domain && domain.length > 0 ? { domain } : {}),
	};
}

export function parseOutcomeEvent(raw: unknown): ParsedOutcome | undefined {
	const traceId = isObj(raw) && raw.v === 1 ? trimStr(raw.traceId) : undefined;
	if (!isObj(raw) || !traceId || typeof raw.question !== "string" || !isDecisionQuestionId(raw.question)) {
		return undefined;
	}
	const outcome: Record<string, unknown> = {};
	for (const flag of ["calledKnowledgeSearch", "calledHarnessRecall", "calledTemporalRecall"] as const) {
		if (typeof raw[flag] === "boolean") outcome[flag] = raw[flag];
	}
	if (Array.isArray(raw.citedCandidates)) {
		outcome.citedCandidates = raw.citedCandidates.filter((item): item is string => typeof item === "string");
	}
	if (isObj(raw.candidateSlots)) {
		const slots = Object.fromEntries(
			Object.entries(raw.candidateSlots).filter((e): e is [string, string] => typeof e[1] === "string"),
		);
		if (Object.keys(slots).length > 0) outcome.candidateSlots = slots;
	}
	if (raw.userAction === null || (typeof raw.userAction === "string" && VALID_ACTIONS.has(raw.userAction))) {
		outcome.userAction = raw.userAction;
	}
	const targetRoute = trimStr(raw.targetRoute);
	if (targetRoute) outcome.targetRoute = targetRoute;
	return Object.keys(outcome).length > 0
		? { question: raw.question, traceId, outcome: outcome as ParsedOutcome["outcome"] }
		: undefined;
}
