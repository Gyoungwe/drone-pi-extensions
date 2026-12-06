import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import {
	ASK_TOPIC,
	type AskAnswerInput,
	type AskHostResponse,
	type AskQuestion,
	type AskRequestPayload,
	type AskToolDetails,
	buildAskDetails,
	formatAskResultText,
	normalizeAskQuestions,
	type RawAskParams,
} from "./ask-user-contract.js";
import { askViaTuiCustom } from "./ask-user-tui.js";
import { NAMESPACE } from "./shared.js";

const OTHER = "Other…";
const DONE = "Done";

const optionSchema = Type.Object({
	value: Type.String({ minLength: 1 }),
	label: Type.Optional(Type.String()),
	description: Type.Optional(Type.String()),
	preview: Type.Optional(Type.String()),
	recommended: Type.Optional(Type.Boolean()),
});

const recommendationSchema = Type.Object({
	value: Type.String({ minLength: 1 }),
	reason: Type.String({ minLength: 1 }),
	confidence: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")])),
	basedOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 8 })),
});

const params = Type.Object({
	title: Type.Optional(Type.String({ maxLength: 120 })),
	kind: Type.Optional(Type.Union([Type.Literal("clarification"), Type.Literal("authorization")])),
	questions: Type.Array(
		Type.Object({
			id: Type.String({ minLength: 1, maxLength: 40 }),
			label: Type.Optional(Type.String({ maxLength: 60 })),
			prompt: Type.String({ minLength: 1, maxLength: 600 }),
			type: Type.Optional(
				Type.Union([
					Type.Literal("single"),
					Type.Literal("multi"),
					Type.Literal("preview"),
					Type.Literal("text"),
				]),
			),
			required: Type.Optional(Type.Boolean()),
			options: Type.Optional(Type.Array(optionSchema, { maxItems: 12 })),
			recommendation: Type.Optional(recommendationSchema),
			recommended: Type.Optional(Type.String()),
			allowOther: Type.Optional(Type.Boolean()),
			allowCustomText: Type.Optional(Type.Boolean()),
		}),
		{ minItems: 1, maxItems: 6 },
	),
});

type Ui = ExtensionContext["ui"];
type AskEventBus = Pick<ExtensionAPI["events"], "emit">;

function menuChoices(question: AskQuestion) {
	const options = question.options.map((option) => {
		const base = option.label ?? option.value;
		return {
			value: option.value,
			label: option.recommended ? `${base} (recommended)` : base,
		};
	});
	if (new Set(options.map((option) => option.label)).size !== options.length) {
		throw new Error(`Question ${question.id} has duplicate options`);
	}
	const offerOther = question.allowCustomText === true;
	const controls = new Set([...(offerOther ? [OTHER] : []), ...(question.type === "multi" ? [DONE] : [])]);
	const clash = options.find((option) => controls.has(option.label));
	if (clash) throw new Error(`Question ${question.id}: "${clash.label}" is a reserved label here; rename it`);
	return { options, offerOther };
}

function dialogPrompt(title: string, question: AskQuestion): string {
	const parts: string[] = [];
	if (title) parts.push(title);
	parts.push(question.prompt);
	if (question.type === "preview") {
		const previews = question.options.map((opt) => `- ${opt.label ?? opt.value}: ${opt.preview ?? ""}`);
		parts.push(previews.join("\n"));
	}
	return parts.join("\n\n");
}

async function askOneViaDialog(
	ui: Ui,
	title: string,
	question: AskQuestion,
	signal?: AbortSignal,
): Promise<AskAnswerInput | undefined> {
	const prompt = dialogPrompt(title, question);
	if (question.type === "text") {
		const text = (await ui.input(prompt, undefined, { signal }))?.trim();
		return text ? { customText: text } : undefined;
	}
	const { options, offerOther } = menuChoices(question);
	const values: string[] = [];
	let customText: string | undefined;
	const extra = offerOther ? [OTHER] : [];
	const multi = question.type === "multi";
	for (;;) {
		const left = options.filter((opt) => !values.includes(opt.value)).map((opt) => opt.label);
		const picked = await ui.select(prompt, [...left, ...extra, ...(multi && values.length ? [DONE] : [])], {
			signal,
		});
		if (picked === undefined)
			return multi && (values.length || customText) ? { values, customText } : undefined;
		if (multi && picked === DONE) return { values, customText };
		if (offerOther && picked === OTHER) {
			const entered = (await ui.input(question.prompt, undefined, { signal }))?.trim();
			if (!entered) continue;
			customText = entered;
			if (!multi) return { values, customText };
			continue;
		}
		const option = options.find((candidate) => candidate.label === picked);
		if (option) values.push(option.value);
		if (!multi || left.length <= 1) return { values, customText };
	}
}

async function askViaHostEvent(
	events: AskEventBus | undefined,
	request: Omit<AskRequestPayload, "v" | "claim" | "reply">,
): Promise<AskHostResponse | undefined> {
	if (!events) return undefined;
	let claimed = false;
	let settled = false;
	let resolveReply: ((value: AskHostResponse) => void) | undefined;
	const replyPromise = new Promise<AskHostResponse>((resolve) => {
		resolveReply = resolve;
	});
	const settle = (response: AskHostResponse) => {
		if (settled) return false;
		settled = true;
		resolveReply?.(response);
		return true;
	};
	const claim = Object.freeze(() => {
		if (claimed) return false;
		claimed = true;
		return true;
	});
	const reply = Object.freeze((response: AskHostResponse) => {
		if (!claimed) return false;
		return settle(response);
	});
	const frozenQuestions = Object.freeze(request.questions.map((q) => Object.freeze({ ...q })));
	const payload: AskRequestPayload = Object.freeze({
		v: 1 as const,
		sessionId: request.sessionId,
		toolCallId: request.toolCallId,
		...(request.title ? { title: request.title } : {}),
		...(request.kind ? { kind: request.kind } : {}),
		questions: frozenQuestions,
		...(request.signal ? { signal: request.signal } : {}),
		claim,
		reply,
	});
	events.emit(ASK_TOPIC, payload);
	if (!claimed) return undefined;
	if (request.signal?.aborted) {
		settle({ kind: "cancel", reason: "aborted" });
		return replyPromise;
	}
	const onAbort = () => settle({ kind: "cancel", reason: "aborted" });
	request.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		return await replyPromise;
	} finally {
		request.signal?.removeEventListener("abort", onAbort);
	}
}

function toToolResult(details: AskToolDetails) {
	return {
		content: [{ type: "text" as const, text: formatAskResultText(details) }],
		details,
	};
}

/** Structured questions: host `pi-core:ask/v1` claim -> TUI `ctx.ui.custom` -> `ctx.ui` select/input. */
export function makeAskUserTool(events?: AskEventBus): ToolDefinition<typeof params> {
	return {
		name: "ask_user",
		label: "Ask User",
		description:
			"Ask the user short structured questions before a preference-, scope- or input-dependent decision. Offer concrete options, recommend one with a grounded reason when helpful. Do not use it for routine confirmations.",
		parameters: params,
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		namespace: NAMESPACE,
		exposure: "model-only",
		async execute(toolCallId, raw, signal, _update, ctx) {
			const input = raw as RawAskParams;
			const title = input.title?.trim() || undefined;
			const questions = normalizeAskQuestions(input);
			if (signal?.aborted) {
				return toToolResult(buildAskDetails(title, questions, { kind: "cancel", reason: "aborted" }));
			}
			const hostResponse = await askViaHostEvent(events, {
				sessionId: ctx.sessionManager.getSessionId(),
				toolCallId,
				title,
				kind: input.kind,
				questions,
				signal,
			});
			if (hostResponse) return toToolResult(buildAskDetails(title, questions, hostResponse));
			if (!ctx.hasUI) {
				return toToolResult({
					v: 1,
					...(title ? { title } : {}),
					cancelled: true,
					reason: "no-ui",
					answers: {},
				});
			}
			if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
				const tuiResponse = await askViaTuiCustom(ctx.ui, title, questions, signal);
				if (tuiResponse) return toToolResult(buildAskDetails(title, questions, tuiResponse));
			}
			const answers: Record<string, AskAnswerInput> = {};
			for (const question of questions) {
				const answer = await askOneViaDialog(ctx.ui, title ?? "", question, signal);
				if (!answer) return toToolResult(buildAskDetails(title, questions, { kind: "cancel" }));
				answers[question.id] = answer;
			}
			return toToolResult(buildAskDetails(title, questions, { kind: "answer", mode: "submit", answers }));
		},
	};
}
