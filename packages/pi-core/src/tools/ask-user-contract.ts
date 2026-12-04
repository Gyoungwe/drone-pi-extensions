/**
 * Pure contract, normalization, and response validation for `ask_user` (`pi-core:ask/v1`).
 * Kept free of `@earendil-works/*` imports so `src/lib.ts` can re-export types and constants.
 */

export const ASK_TOPIC = "pi-core:ask/v1";
export const ASK_RESPONSE_BRAND = Symbol.for("@gyoungwe/pi-core/ask-response@1");

export type AskQuestionType = "single" | "multi" | "preview" | "text";
export type AskRequestKind = "clarification" | "authorization";
export type AskRecommendationConfidence = "high" | "medium" | "low";

export interface AskRecommendation {
	value: string;
	reason: string;
	confidence?: AskRecommendationConfidence;
	basedOn?: string[];
}

export interface AskOption {
	value: string;
	label?: string;
	description?: string;
	preview?: string;
	recommended?: boolean;
}

export interface AskQuestion {
	id: string;
	label: string;
	prompt: string;
	type: AskQuestionType;
	required: boolean;
	options: AskOption[];
	recommendation?: AskRecommendation;
	allowCustomText?: boolean;
}

export interface AskAnswerInput {
	values?: string[];
	customText?: string;
	note?: string;
	optionNotes?: Record<string, string>;
}

export interface AskAnswer {
	values: string[];
	labels: string[];
	indices: number[];
	customText?: string;
	note?: string;
	optionNotes?: Record<string, string>;
	recommendation?: AskRecommendation;
}

export type AskHostResponse =
	| {
			[ASK_RESPONSE_BRAND]?: true;
			v?: 1;
			kind: "answer";
			mode?: "submit" | "elaborate";
			answers: Record<string, AskAnswerInput>;
	  }
	| {
			[ASK_RESPONSE_BRAND]?: true;
			v?: 1;
			kind: "cancel";
			reason?: string;
	  };

export interface AskRequestPayload {
	readonly v: 1;
	readonly sessionId: string;
	readonly toolCallId: string;
	readonly title?: string;
	readonly kind?: AskRequestKind;
	readonly questions: readonly AskQuestion[];
	readonly signal?: AbortSignal;
	readonly claim: () => boolean;
	readonly reply: (response: AskHostResponse) => boolean;
}

export interface AskQuestionSummary {
	id: string;
	label: string;
	prompt: string;
	type: AskQuestionType;
	recommendation?: AskRecommendation;
	allowCustomText?: boolean;
}

export interface AskToolDetails {
	v: 1;
	title?: string;
	cancelled: boolean;
	reason?: string;
	mode?: "submit" | "elaborate";
	questions?: AskQuestionSummary[];
	answers: Record<string, AskAnswer>;
}

export interface RawAskQuestionInput {
	id: string;
	label?: string;
	prompt: string;
	type?: AskQuestionType;
	required?: boolean;
	options?: readonly AskOption[];
	recommendation?: AskRecommendation;
	recommended?: string;
	allowOther?: boolean;
	allowCustomText?: boolean;
}

export interface RawAskParams {
	title?: string;
	kind?: AskRequestKind;
	questions: readonly RawAskQuestionInput[];
}

function normalizeOptions(raw: readonly AskOption[] | undefined, index: number): AskOption[] {
	const values = new Set<string>();
	return (raw ?? []).map((option) => {
		const value = option.value.trim();
		if (!value || values.has(value)) {
			throw new Error(`Question ${index + 1}: option values must be unique and non-empty`);
		}
		values.add(value);
		return {
			value,
			label: option.label?.trim() || value,
			...(option.description?.trim() ? { description: option.description.trim() } : {}),
			...(option.preview?.trim() ? { preview: option.preview.trim() } : {}),
			...(option.recommended ? { recommended: true } : {}),
		};
	});
}

function normalizeRecommendation(
	raw: AskRecommendation | undefined,
	options: readonly AskOption[],
	index: number,
): AskRecommendation | undefined {
	if (!raw) return undefined;
	const value = raw.value.trim();
	if (!value || !options.some((option) => option.value === value)) {
		throw new Error(`Question ${index + 1}: recommendation must point to an available option`);
	}
	const reason = raw.reason.trim();
	if (!reason) throw new Error(`Question ${index + 1}: recommendation reason is required`);
	const basedOn = raw.basedOn?.map((item) => item.trim()).filter(Boolean);
	return {
		value,
		reason,
		...(raw.confidence ? { confidence: raw.confidence } : {}),
		...(basedOn?.length ? { basedOn } : {}),
	};
}

export function normalizeAskQuestions(params: RawAskParams): AskQuestion[] {
	const ids = new Set<string>();
	return params.questions.map((q, index) => {
		const id = q.id.trim();
		if (!id || ids.has(id)) throw new Error(`ask_user question ids must be unique and non-empty: ${q.id}`);
		ids.add(id);
		const prompt = q.prompt.trim();
		if (!prompt) throw new Error(`Question ${index + 1}: prompt is required`);
		const options = normalizeOptions(q.options, index);
		const type = q.type ?? "single";
		if (type !== "text" && options.length === 0) {
			throw new Error(`Question ${id} needs options`);
		}
		if (type === "preview" && options.some((option) => !option.preview)) {
			throw new Error(`Question ${index + 1}: preview questions require preview text for every option`);
		}
		const recommendation = normalizeRecommendation(q.recommendation, options, index);
		const recommendedValue = recommendation?.value ?? q.recommended?.trim();
		const displayOptions = recommendedValue
			? options.map((option) =>
					option.value === recommendedValue ? { ...option, recommended: true } : option,
				)
			: options;
		const allowCustomText = q.allowCustomText ?? q.allowOther;
		return {
			id,
			label: q.label?.trim() || `Q${index + 1}`,
			prompt,
			type,
			required: q.required ?? false,
			options: displayOptions,
			...(recommendation ? { recommendation } : {}),
			...(allowCustomText === undefined ? {} : { allowCustomText }),
		};
	});
}

export function summarizeQuestion(q: AskQuestion): AskQuestionSummary {
	return {
		id: q.id,
		label: q.label,
		prompt: q.prompt,
		type: q.type,
		...(q.recommendation ? { recommendation: q.recommendation } : {}),
		...(q.allowCustomText === undefined ? {} : { allowCustomText: q.allowCustomText }),
	};
}

function normalizeAnswer(question: AskQuestion, input: AskAnswerInput): AskAnswer | null {
	const selected = (input.values ?? []).map((value) => {
		const index = question.options.findIndex((option) => option.value === value);
		if (index < 0) throw new Error(`Unknown option value "${value}" for question "${question.id}"`);
		const option = question.options[index];
		return { value, label: option?.label ?? value, index: index + 1 };
	});
	const customText = input.customText?.trim() || undefined;
	if (customText && question.allowCustomText === false) {
		throw new Error(`Question "${question.id}" does not accept custom text`);
	}
	if ((question.type === "single" || question.type === "preview") && selected.length > 1) {
		throw new Error(`Question "${question.id}" accepts one option`);
	}
	const note = input.note?.trim() || undefined;
	if (!selected.length && !customText && !note) return null;
	const optionNotes = input.optionNotes
		? Object.fromEntries(
				selected
					.map((item) => [item.value, input.optionNotes?.[item.value]?.trim()])
					.filter((entry): entry is [string, string] => Boolean(entry[1])),
			)
		: undefined;
	return {
		values: [...selected.map((item) => item.value), ...(customText ? [customText] : [])],
		labels: [...selected.map((item) => item.label), ...(customText ? [customText] : [])],
		indices: selected.map((item) => item.index),
		...(customText ? { customText } : {}),
		...(note ? { note } : {}),
		...(optionNotes && Object.keys(optionNotes).length ? { optionNotes } : {}),
		...(question.recommendation ? { recommendation: question.recommendation } : {}),
	};
}

export function buildAskDetails(
	title: string | undefined,
	questions: readonly AskQuestion[],
	response: AskHostResponse | undefined,
): AskToolDetails {
	const summaries = questions.map(summarizeQuestion);
	if (!response || response.kind === "cancel") {
		return {
			v: 1,
			...(title ? { title } : {}),
			cancelled: true,
			...(response?.reason ? { reason: response.reason } : {}),
			mode: "submit",
			questions: summaries,
			answers: {},
		};
	}
	const answers: Record<string, AskAnswer> = {};
	for (const [id, input] of Object.entries(response.answers ?? {})) {
		const question = questions.find((q) => q.id === id);
		if (!question) throw new Error(`Unknown ask_user question id: ${id}`);
		const normalized = normalizeAnswer(question, input);
		if (normalized) answers[id] = normalized;
	}
	return {
		v: 1,
		...(title ? { title } : {}),
		cancelled: false,
		mode: response.mode ?? "submit",
		questions: summaries,
		answers,
	};
}

export function formatAskResultText(details: AskToolDetails): string {
	if (details.cancelled) {
		return details.reason === "no-ui"
			? "No interactive UI: the user cannot be asked here."
			: "User cancelled the questions.";
	}
	const questions = details.questions ?? [];
	const lines = questions.map((q) => {
		const answer = details.answers[q.id];
		if (!answer || answer.labels.length === 0) return `${q.label}: (no answer)`;
		return `${q.label}: ${answer.labels.join(", ")}`;
	});
	return details.mode === "elaborate" ? `${lines.join("\n")}\n(User asked to elaborate)` : lines.join("\n");
}
