import type { ClassifierContext, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import { classify as classifySystemOne } from "@earendil-works/pi-ai/api/typesafe-system-one";
import { type DecisionFallbackReason, SAFE_JEV_MODEL_RE } from "../contracts.js";
import type { DecisionQuestionSpec, DecisionValue } from "./questions.js";

/** One answer: the value and how sure the model is of that value (0–1). */
export interface DecisionVerdict {
	readonly value: DecisionValue;
	readonly confidence: number;
}

export interface DecisionEndpoint {
	readonly baseUrl: string;
	readonly model: string;
	readonly apiKey: string;
	readonly timeoutMs: number;
	readonly fetch?: typeof fetch;
}

export interface DecisionUsage {
	readonly input: number;
	readonly output: number;
}

export type ModelOutcome =
	| {
			readonly ok: true;
			readonly verdicts: Record<string, DecisionVerdict>;
			readonly usage?: DecisionUsage;
			readonly resolvedModel?: string;
	  }
	| {
			readonly ok: false;
			readonly reason: Exclude<
				DecisionFallbackReason,
				"disabled" | "no-key" | "local-not-installed" | "low-confidence"
			>;
			readonly status?: number;
			readonly usage?: DecisionUsage;
	  };

export type ProbeOutcome =
	| { readonly ok: true; readonly resolvedModel?: string; readonly availableModels: string[] }
	| { readonly ok: false; readonly unsupported: true }
	| {
			readonly ok: false;
			readonly unsupported?: false;
			readonly reason: Exclude<
				DecisionFallbackReason,
				"disabled" | "no-key" | "local-not-installed" | "low-confidence"
			>;
			readonly status?: number;
	  };

/** A System One classifier at the configured address; any service speaking the protocol works. */
function classifierModel(endpoint: DecisionEndpoint): ClassifierModel<string> {
	return {
		type: "classifier",
		id: endpoint.model,
		name: endpoint.model,
		api: "typesafe-system-one",
		provider: "drone-decision-model",
		baseUrl: endpoint.baseUrl,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
	};
}

const unit = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

function normalizeScoreValue(
	question: Extract<DecisionQuestionSpec["questions"][string], { type: "score" }>,
	rawScore: unknown,
	hasLegendScale: boolean,
): number | undefined {
	if (typeof rawScore !== "number" || !Number.isFinite(rawScore) || rawScore < 0) return undefined;
	const maxLevel = Math.max(1, question.criteria.length - 1);
	if (rawScore > maxLevel) return undefined;
	const normalized = hasLegendScale ? rawScore / maxLevel : rawScore;
	return unit(normalized) ? normalized : undefined;
}

function verdictFor(
	question: DecisionQuestionSpec["questions"][string],
	answer: ClassifierResult["answers"][string] | undefined,
	hasLegendScale = false,
): DecisionVerdict | undefined {
	if (!answer || answer.type !== question.type) return undefined;
	if (answer.type === "bool") {
		if (!unit(answer.probability)) return undefined;
		const yes = answer.probability >= 0.5;
		return { value: yes, confidence: yes ? answer.probability : 1 - answer.probability };
	}
	if (answer.type === "choice") {
		if (question.type !== "choice" || !Object.hasOwn(question.criteria, answer.choice)) return undefined;
		const confidence = answer.probabilities[answer.choice] ?? answer.confidence;
		return unit(confidence) ? { value: answer.choice, confidence } : undefined;
	}
	if (question.type !== "score") return undefined;
	const score = normalizeScoreValue(question, answer.score, hasLegendScale);
	return score !== undefined && unit(answer.confidence)
		? { value: score, confidence: answer.confidence }
		: undefined;
}

/** Every sub-question answered with a well-formed value, or undefined. */
export function readVerdicts(
	spec: DecisionQuestionSpec,
	answers: ClassifierResult["answers"],
	scoreLegendIds?: ReadonlySet<string>,
): Record<string, DecisionVerdict> | undefined {
	const verdicts: Record<string, DecisionVerdict> = {};
	for (const [id, question] of Object.entries(spec.questions)) {
		const verdict = verdictFor(question, answers[id], scoreLegendIds?.has(id) === true);
		if (!verdict) return undefined;
		verdicts[id] = verdict;
	}
	return verdicts;
}

function readScoreLegendIds(payload: unknown): Set<string> {
	const ids = new Set<string>();
	if (typeof payload !== "object" || payload === null) return ids;
	const answers = (payload as Record<string, unknown>).answers;
	if (typeof answers !== "object" || answers === null || Array.isArray(answers)) return ids;
	for (const [id, entry] of Object.entries(answers as Record<string, unknown>)) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
		const legend = (entry as Record<string, unknown>).legend;
		if (typeof legend === "object" && legend !== null && !Array.isArray(legend)) ids.add(id);
	}
	return ids;
}

const SAFE_MODEL_STRING_RE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/i;

function readModelString(payload: unknown): string | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const model = (payload as Record<string, unknown>).model;
	const trimmed = typeof model === "string" ? model.trim() : "";
	return trimmed && SAFE_MODEL_STRING_RE.test(trimmed) ? trimmed : undefined;
}

function parseJevParts(id: string): { numeric: boolean; parts: number[]; prerelease: boolean } {
	const raw = id.replace(/^jev-/i, "");
	const match = /^(\d+(?:\.\d+)*)(?:([-+].+))?$/.exec(raw);
	if (!match?.[1]) return { numeric: false, parts: [], prerelease: true };
	return {
		numeric: true,
		parts: match[1].split(".").map(Number),
		prerelease: Boolean(match[2]),
	};
}

function compareJevVersion(a: string, b: string): number {
	const pa = parseJevParts(a);
	const pb = parseJevParts(b);
	if (pa.numeric !== pb.numeric) return pa.numeric ? -1 : 1;
	const len = Math.max(pa.parts.length, pb.parts.length);
	for (let i = 0; i < len; i++) {
		const diff = (pb.parts[i] ?? 0) - (pa.parts[i] ?? 0);
		if (diff !== 0) return diff;
	}
	if (pa.prerelease !== pb.prerelease) return pa.prerelease ? 1 : -1;
	return b.localeCompare(a);
}

function extractJevModelIds(payload: unknown): string[] {
	const items: unknown[] = Array.isArray(payload)
		? payload
		: typeof payload === "object" && payload !== null
			? Array.isArray((payload as Record<string, unknown>).data)
				? ((payload as Record<string, unknown>).data as unknown[])
				: Array.isArray((payload as Record<string, unknown>).models)
					? ((payload as Record<string, unknown>).models as unknown[])
					: []
			: [];
	return items
		.map((item) => {
			if (typeof item === "string") return item.trim();
			if (typeof item === "object" && item !== null) {
				const record = item as Record<string, unknown>;
				const id = record.name ?? record.id ?? record.model;
				return typeof id === "string" ? id.trim() : "";
			}
			return "";
		})
		.filter((id) => SAFE_JEV_MODEL_RE.test(id));
}

/** Extracts all unique concrete `jev-*` model ids from a `/models` payload, ordered newest first. */
export function listAvailableJevModels(payload: unknown): string[] {
	const seen = new Map<string, string>();
	for (const id of extractJevModelIds(payload)) {
		const lower = id.toLowerCase();
		if (lower === "jev-latest" || seen.has(lower)) continue;
		seen.set(lower, id);
	}
	return [...seen.values()].sort(compareJevVersion);
}

/** Extracts the latest concrete `jev-*` model id from a `/models` payload (OpenAI or TypeSafe list shape). */
export function pickLatestJevModel(payload: unknown): string | undefined {
	const concrete = listAvailableJevModels(payload);
	if (concrete.length > 0) return concrete[0];
	return extractJevModelIds(payload)[0];
}

/**
 * Zero-cost probe against `GET <baseUrl>/models`. Returns `{ ok: false, unsupported: true }` when a stub
 * server only implements `/systemone` (404/405), so callers can fall back to a lightweight classification probe.
 */
export async function probeDecisionModel(endpoint: DecisionEndpoint): Promise<ProbeOutcome> {
	const send = endpoint.fetch ?? globalThis.fetch;
	const url = `${endpoint.baseUrl.replace(/\/+$/, "")}/models`;
	const signal = AbortSignal.timeout(endpoint.timeoutMs);
	try {
		const response = await send(url, {
			method: "GET",
			headers: { authorization: `Bearer ${endpoint.apiKey}`, accept: "application/json" },
			redirect: "error",
			signal,
		});
		if (response.status === 404 || response.status === 405) return { ok: false, unsupported: true };
		if (!response.ok) return { ok: false, reason: "http-error", status: response.status };
		const body: unknown = await response.json().catch(() => null);
		if (typeof body !== "object" || body === null) {
			return { ok: false, reason: "malformed", status: response.status };
		}
		const availableModels = listAvailableJevModels(body);
		const resolvedModel = availableModels[0] ?? pickLatestJevModel(body);
		return { ok: true, resolvedModel, availableModels };
	} catch {
		return signal.aborted ? { ok: false, reason: "timeout" } : { ok: false, reason: "network" };
	}
}

/**
 * One request, no retries, bounded by the endpoint timeout. Pi's classifier never throws; the
 * wrapped fetch tells a refused connection, an HTTP error and a malformed answer apart, and
 * captures the concrete `model` field from the JSON body (Pi 1.8 keeps `model.id` as the alias).
 */
export async function askDecisionModel(
	endpoint: DecisionEndpoint,
	spec: DecisionQuestionSpec,
	context: ClassifierContext,
): Promise<ModelOutcome> {
	const transport: {
		status?: number;
		failed?: boolean;
		resolvedModel?: string;
		scoreLegendIds?: Set<string>;
	} = {};
	const send = endpoint.fetch ?? globalThis.fetch;
	const tracked: typeof fetch = async (input, init) => {
		try {
			// A redirect would carry the command text to an address the user never configured.
			const response = await send(input, { ...init, redirect: "error" });
			transport.status = response.status;
			if (response.ok) {
				const parsed = await response
					.clone()
					.json()
					.catch(() => null);
				const model = readModelString(parsed);
				if (model) transport.resolvedModel = model;
				transport.scoreLegendIds = readScoreLegendIds(parsed);
			}
			return response;
		} catch (error) {
			transport.failed = true;
			throw error;
		}
	};
	const signal = AbortSignal.timeout(endpoint.timeoutMs);
	const result = await classifySystemOne(classifierModel(endpoint), context, {
		apiKey: endpoint.apiKey,
		signal,
		maxRetries: 0,
		fetch: tracked,
	});
	const usage = result.usage ? { input: result.usage.input, output: result.usage.output } : undefined;
	const status = transport.status;
	if (signal.aborted) return { ok: false, reason: "timeout", status, usage };
	if (result.stopReason === "stop") {
		const verdicts = readVerdicts(spec, result.answers, transport.scoreLegendIds);
		if (verdicts) {
			return {
				ok: true,
				verdicts,
				usage,
				...(transport.resolvedModel ? { resolvedModel: transport.resolvedModel } : {}),
			};
		}
		return { ok: false, reason: "malformed", status, usage };
	}
	if (transport.failed) return { ok: false, reason: "network", usage };
	if (status !== undefined && status >= 400) return { ok: false, reason: "http-error", status, usage };
	return { ok: false, reason: "malformed", status, usage };
}
