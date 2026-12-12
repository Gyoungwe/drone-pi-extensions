import type { DecisionFallbackReason } from "../contracts.js";
import {
	type CorpusEngine,
	type CorpusErrorKind,
	type CorpusLicenseTier,
	type CorpusOutcome,
	type CorpusTeacherJudgment,
	type DecisionCorpusStore,
	doubleScrubText,
	TEACHER_RATIONALE_MAX_CHARS,
	type TeacherTrigger,
} from "./corpus-store.js";
import type { Decision } from "./decision-point.js";
import { decisionEgress, egressFingerprint } from "./egress.js";
import { DECISION_QUESTIONS, type DecisionQuestionId, type DecisionValue } from "./questions.js";
import type { DecisionStore } from "./store.js";

const GRAY_ZONE_MIN_CONFIDENCE = 0.45;
const SHADOW_SAMPLE_RATE = 0.1;
export const TEACHER_MAX_TOKENS = 128;

const CLOSED_MODEL_PATTERNS: readonly RegExp[] = [
	/(?:^|[/:\-_.\s])(?:claude|gemini|grok|command-r|gpt-[0-9]|o[134](?:-|$|[/:\-_.\s]))/i,
];

const CLOSED_PROVIDER_PATTERNS: readonly RegExp[] = [/^(?:anthropic|openai|cohere|xai)\//i];

const OPEN_WEIGHTS_PATTERNS: readonly RegExp[] = [
	/^(?:ollama|local|lmstudio|vllm|llamacpp|strata)\//i,
	/(?:^|[/:\-_.\s])(?:deepseek|qwen|gemma|llama|mistral|mixtral|internlm|baichuan|starcoder|codellama|olmo|falcon|rwkv)(?:[0-9]|$|[/:\-_.\s])/i,
	/(?:^|[/:\-_.\s])(?:phi|yi|glm)-?[0-9]/i,
];

/** Fail-closed training-data compliance tier classifier for a teacher model or user-outcome label. */
export function classifyLicenseTier(
	modelId: string,
	source: "teacher" | "user-outcome" = "teacher",
): CorpusLicenseTier {
	if (source === "user-outcome") return "user-outcome";
	const normalized = modelId.trim();
	if (!normalized) return "closed-api";
	if (CLOSED_MODEL_PATTERNS.some((re) => re.test(normalized))) return "closed-api";
	if (CLOSED_PROVIDER_PATTERNS.some((re) => re.test(normalized))) return "closed-api";
	if (OPEN_WEIGHTS_PATTERNS.some((re) => re.test(normalized))) return "open-weights";
	return "closed-api";
}

export interface TeacherTriggerContext {
	readonly decision: Decision;
	/** Raw model confidences before low-confidence fallback (when available). */
	readonly rawMinConfidence?: number;
	readonly rng?: () => number;
}

/**
 * Decides whether a turn should trigger an async teacher judgment:
 * - Gray-zone active learning: `low-confidence` fallback or confidence in `[0.45, threshold)`
 * - High-confidence 10% shadow sampling: `source === "model"` and `rng() < 0.1`
 */
export function selectTeacherTrigger(ctx: TeacherTriggerContext): TeacherTrigger | undefined {
	const threshold = DECISION_QUESTIONS[ctx.decision.question].threshold;
	if (ctx.decision.source === "fallback" && ctx.decision.reason === "low-confidence") {
		return "gray-zone";
	}
	if (
		ctx.rawMinConfidence !== undefined &&
		ctx.rawMinConfidence >= GRAY_ZONE_MIN_CONFIDENCE &&
		ctx.rawMinConfidence < threshold
	) {
		return "gray-zone";
	}
	if (ctx.decision.source === "model") {
		const draw = (ctx.rng ?? Math.random)();
		if (draw >= 0 && draw < SHADOW_SAMPLE_RATE) return "shadow-10pct";
	}
	return undefined;
}

export interface TeacherModelCompletion {
	readonly model: string;
	readonly text: string;
}

/** Callback that reuses the active/default main model for a short structured judgment. */
export type TeacherModelRunner = (params: {
	readonly prompt: string;
	readonly maxTokens: number;
}) => Promise<TeacherModelCompletion | undefined>;

/** Builds a compact, bounded prompt asking the main model for enum JSON + <=40 char rationale. */
function buildTeacherPrompt(
	question: DecisionQuestionId,
	scrubbedInput: Readonly<Record<string, string | boolean>>,
): string {
	const spec = DECISION_QUESTIONS[question];
	const fields = Object.entries(spec.questions)
		.map(([key, q]) => {
			if (q.type === "bool") return `"${key}": boolean (${q.instructions})`;
			if (q.type === "choice")
				return `"${key}": one of ${JSON.stringify(Object.keys(q.criteria))} (${q.instructions})`;
			return `"${key}": number in [0,1] (${q.instructions})`;
		})
		.join("\n");
	return [
		`Judge decision "${question}". Reply ONLY with compact JSON: {"expected":{...},"rationale":"<=40 chars"}.`,
		`Input: ${JSON.stringify(scrubbedInput)}`,
		`Schema:\n${fields}`,
	].join("\n");
}

function coerceExpectedValue(
	q: (typeof DECISION_QUESTIONS)[DecisionQuestionId]["questions"][string],
	raw: unknown,
): DecisionValue | undefined {
	if (q.type === "bool" && typeof raw === "boolean") return raw;
	if (q.type === "choice" && typeof raw === "string" && Object.hasOwn(q.criteria, raw)) return raw;
	if (q.type === "score" && typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1)
		return raw;
	return undefined;
}

/** Parses and validates the teacher model's compact JSON response. */
function parseTeacherResponse(
	question: DecisionQuestionId,
	text: string,
): { expected: Record<string, DecisionValue>; rationale: string } | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(start, end + 1));
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const rec = parsed as { expected?: unknown; rationale?: unknown };
	if (!rec.expected || typeof rec.expected !== "object") return undefined;
	const rawExpected = rec.expected as Record<string, unknown>;
	const spec = DECISION_QUESTIONS[question];
	const expected: Record<string, DecisionValue> = {};
	for (const [key, q] of Object.entries(spec.questions)) {
		const val = coerceExpectedValue(q, rawExpected[key]);
		if (val !== undefined) expected[key] = val;
	}
	if (Object.keys(expected).length === 0) return undefined;
	const rationale =
		typeof rec.rationale === "string" ? doubleScrubText(rec.rationale, TEACHER_RATIONALE_MAX_CHARS) : "";
	return { expected, rationale };
}

/** Runs teacher judgment asynchronously and patches the corpus record by `traceId`. Never throws. */
async function runTeacherJudgment(params: {
	readonly store: DecisionCorpusStore;
	readonly runner: TeacherModelRunner;
	readonly question: DecisionQuestionId;
	readonly traceId: string;
	readonly trigger: TeacherTrigger;
	readonly scrubbedInput: Readonly<Record<string, string | boolean>>;
}): Promise<CorpusTeacherJudgment | undefined> {
	try {
		const prompt = buildTeacherPrompt(params.question, params.scrubbedInput);
		const completion = await params.runner({ prompt, maxTokens: TEACHER_MAX_TOKENS });
		if (!completion) return undefined;
		const parsed = parseTeacherResponse(params.question, completion.text);
		if (!parsed) return undefined;
		const judgment: CorpusTeacherJudgment = {
			model: completion.model,
			trigger: params.trigger,
			licenseTier: classifyLicenseTier(completion.model, "teacher"),
			expected: parsed.expected,
			rationale: parsed.rationale,
		};
		await params.store.patchByTraceId(params.question, params.traceId, { teacher: judgment });
		return judgment;
	} catch {
		return undefined;
	}
}

/** Records a 100% free behavior gold label (`licenseTier: "user-outcome"`) into the corpus by `traceId`. */
export async function recordBehaviorOutcome(
	store: DecisionCorpusStore,
	question: DecisionQuestionId,
	traceId: string,
	outcome: Omit<CorpusOutcome, "licenseTier">,
): Promise<boolean> {
	return store.patchByTraceId(question, traceId, {
		outcome: { ...outcome, licenseTier: "user-outcome" },
	});
}

export interface ExternalDecisionRecord {
	readonly traceId: string;
	readonly question: DecisionQuestionId;
	readonly input: Readonly<Record<string, unknown>>;
	readonly jev: {
		readonly model: string;
		readonly engine?: CorpusEngine;
		readonly source: "model" | "fallback";
		readonly reason?: DecisionFallbackReason;
		readonly verdicts: Readonly<Record<string, readonly [DecisionValue, number | null]>>;
	};
	readonly latencyMs?: number;
	readonly rawMinConfidence?: number;
	readonly rawConfidences?: Readonly<Record<string, number>>;
	readonly errorKind?: CorpusErrorKind;
	readonly domain?: readonly string[];
	readonly startedIso?: string;
}

/** Records an external decision into `decision-trail.json` when enabled, and captures corpus/teacher if enabled. */
export async function recordExternalCorpusEntry(params: {
	readonly store: DecisionStore;
	readonly corpus: DecisionCorpusStore;
	readonly record: ExternalDecisionRecord;
	readonly now?: () => number;
	readonly teacherRunner?: TeacherModelRunner;
	readonly teacherRng?: () => number;
}): Promise<boolean> {
	try {
		const settings = await params.store.readSettings();
		const { record } = params;
		const startedIso = record.startedIso ?? new Date((params.now ?? Date.now)()).toISOString();
		let recorded = false;
		if (settings.enabled && Object.hasOwn(DECISION_QUESTIONS, record.question)) {
			const egress = decisionEgress(record.question, record.input);
			const latencyMs =
				typeof record.latencyMs === "number" && Number.isFinite(record.latencyMs) && record.latencyMs >= 0
					? Math.round(record.latencyMs)
					: 0;
			const engine = record.jev.engine === "laya-local" ? "laya-local" : "hosted-jev";
			await params.store.append({
				t: startedIso,
				question: record.question,
				source: record.jev.source,
				engine,
				...(record.jev.reason ? { reason: record.jev.reason } : {}),
				verdicts: record.jev.verdicts,
				...(record.rawConfidences && Object.keys(record.rawConfidences).length > 0
					? { rawConfidences: record.rawConfidences }
					: {}),
				latencyMs,
				sent: egressFingerprint(egress.context),
				dropped: egress.dropped.length,
				truncated: egress.truncated.length,
				scrubbed: egress.scrubbed,
			});
			recorded = true;
		}
		if (!settings.corpusCaptureEnabled) return recorded;
		const decision: Decision = {
			traceId: record.traceId,
			question: record.question,
			source: record.jev.source,
			...(record.jev.reason ? { reason: record.jev.reason } : {}),
			verdicts: Object.fromEntries(
				Object.entries(record.jev.verdicts).map(([k, [value, confidence]]) => [k, { value, confidence }]),
			),
		};
		await captureCorpusAndScheduleTeacher({
			store: params.corpus,
			traceId: record.traceId,
			startedIso,
			question: record.question,
			input: record.input,
			decision,
			modelLabel: record.jev.model,
			verdicts: record.jev.verdicts,
			rawMinConfidence: record.rawMinConfidence,
			rawConfidences: record.rawConfidences,
			latencyMs: record.latencyMs,
			engine: record.jev.engine,
			errorKind: record.errorKind,
			domain: record.domain,
			teacherRunner: params.teacherRunner,
			teacherRng: params.teacherRng,
		});
		return true;
	} catch {
		return false;
	}
}
export async function captureCorpusAndScheduleTeacher(params: {
	readonly store: DecisionCorpusStore;
	readonly traceId: string;
	readonly startedIso: string;
	readonly question: DecisionQuestionId;
	readonly input: Readonly<Record<string, unknown>>;
	readonly decision: Decision;
	readonly modelLabel: string;
	readonly verdicts: Readonly<Record<string, readonly [DecisionValue, number | null]>>;
	readonly rawMinConfidence?: number;
	readonly rawConfidences?: Readonly<Record<string, number>>;
	readonly latencyMs?: number;
	readonly engine?: CorpusEngine;
	readonly errorKind?: CorpusErrorKind;
	readonly domain?: readonly string[];
	readonly teacherRunner?: TeacherModelRunner;
	readonly teacherRng?: () => number;
}): Promise<void> {
	try {
		const cleanEntry = await params.store.append({
			v: 1,
			traceId: params.traceId,
			t: params.startedIso,
			question: params.question,
			input: params.input as Record<string, string | boolean>,
			jev: {
				model: params.modelLabel,
				...(params.engine ? { engine: params.engine } : {}),
				source: params.decision.source,
				...(params.decision.reason ? { reason: params.decision.reason } : {}),
				verdicts: params.verdicts,
			},
			...(params.rawMinConfidence !== undefined ? { rawMinConfidence: params.rawMinConfidence } : {}),
			...(params.rawConfidences ? { rawConfidences: params.rawConfidences } : {}),
			...(params.latencyMs !== undefined ? { latencyMs: params.latencyMs } : {}),
			...(params.errorKind ? { errorKind: params.errorKind } : {}),
			...(params.domain ? { domain: params.domain } : {}),
			teacher: null,
			outcome: null,
		});
		if (!params.teacherRunner) return;
		const trigger = selectTeacherTrigger({
			decision: params.decision,
			rawMinConfidence: params.rawMinConfidence,
			rng: params.teacherRng,
		});
		if (!trigger) return;
		void runTeacherJudgment({
			store: params.store,
			runner: params.teacherRunner,
			question: params.question,
			traceId: params.traceId,
			trigger,
			scrubbedInput: cleanEntry.input,
		});
	} catch {
		// Corpus capture errors must never fail or block the decision hot path.
	}
}
