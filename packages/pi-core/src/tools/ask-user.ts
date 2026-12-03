import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { NAMESPACE, versioned } from "./shared.js";

const OTHER = "Other…";
const DONE = "Done";

const params = Type.Object({
	title: Type.Optional(Type.String({ maxLength: 120 })),
	questions: Type.Array(
		Type.Object({
			id: Type.String({ minLength: 1, maxLength: 40 }),
			prompt: Type.String({ minLength: 1, maxLength: 600 }),
			type: Type.Optional(Type.Union([Type.Literal("single"), Type.Literal("multi"), Type.Literal("text")])),
			options: Type.Optional(
				Type.Array(
					Type.Object({ value: Type.String({ minLength: 1 }), label: Type.Optional(Type.String()) }),
					{
						maxItems: 12,
					},
				),
			),
			recommended: Type.Optional(Type.String({ description: "Value of the option you recommend." })),
			allowOther: Type.Optional(Type.Boolean({ description: "Offer a free-text answer too." })),
		}),
		{ minItems: 1, maxItems: 6 },
	),
});
type Question = Static<typeof params>["questions"][number];
type Ui = ExtensionContext["ui"];

export interface AskAnswer {
	values: string[];
	labels: string[];
}

function choices(question: Question) {
	const options = (question.options ?? []).map((option) => {
		const label = option.label?.trim() || option.value;
		return {
			value: option.value,
			label: option.value === question.recommended ? `${label} (recommended)` : label,
		};
	});
	if (question.type !== "text" && !options.length) throw new Error(`Question ${question.id} needs options`);
	if (new Set(options.map((option) => option.label)).size !== options.length)
		throw new Error(`Question ${question.id} has duplicate options`);
	// The menu returns labels only, so an option cannot share a label with a control the menu offers.
	const controls = [...(question.allowOther ? [OTHER] : []), ...(question.type === "multi" ? [DONE] : [])];
	const clash = options.find((option) => controls.includes(option.label));
	if (clash) throw new Error(`Question ${question.id}: "${clash.label}" is a reserved label here; rename it`);
	return options;
}

/** One question through `ctx.ui`; undefined = the user dismissed it. */
async function ask(
	ui: Ui,
	title: string,
	question: Question,
	signal?: AbortSignal,
): Promise<AskAnswer | undefined> {
	const prompt = title ? `${title}\n\n${question.prompt}` : question.prompt;
	if (question.type === "text") {
		const text = (await ui.input(prompt, undefined, { signal }))?.trim();
		return text ? { values: [text], labels: [text] } : undefined;
	}
	const options = choices(question);
	const answer: AskAnswer = { values: [], labels: [] };
	const extra = question.allowOther ? [OTHER] : [];
	for (;;) {
		const left = options
			.filter((option) => !answer.values.includes(option.value))
			.map((option) => option.label);
		const multi = question.type === "multi";
		const picked = await ui.select(
			prompt,
			[...left, ...extra, ...(multi && answer.values.length ? [DONE] : [])],
			{ signal },
		);
		if (picked === undefined) return multi && answer.values.length ? answer : undefined;
		if (multi && picked === DONE) return answer;
		const other = !!question.allowOther && picked === OTHER;
		const custom = other ? (await ui.input(question.prompt, undefined, { signal }))?.trim() : undefined;
		const option = options.find((candidate) => candidate.label === picked);
		if (other && !custom) continue;
		answer.values.push(custom ?? option?.value ?? picked);
		answer.labels.push(custom ?? picked);
		if (!multi || left.length <= 1) return answer;
	}
}

/** Structured questions through Pi's own dialogs (`ctx.ui`); the model gets the answers back. */
export function makeAskUserTool(): ToolDefinition<typeof params> {
	return {
		name: "ask_user",
		label: "Ask User",
		description:
			"Ask the user short structured questions before a preference-, scope- or input-dependent decision. Offer concrete options, mark the one you recommend and say why in the prompt. Do not use it for routine confirmations.",
		parameters: params,
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		namespace: NAMESPACE,
		exposure: "model-only",
		async execute(_id, p, signal, _update, ctx) {
			if (new Set(p.questions.map((q) => q.id)).size !== p.questions.length)
				throw new Error("ask_user question ids must be unique");
			if (!ctx.hasUI)
				return versioned(
					{ cancelled: true, reason: "no-ui", answers: {} },
					"No interactive UI: the user cannot be asked here.",
				);
			const answers: Record<string, AskAnswer> = {};
			for (const question of p.questions) {
				const answer = await ask(ctx.ui, p.title?.trim() ?? "", question, signal);
				if (!answer) return versioned({ cancelled: true, answers }, "User cancelled the questions.");
				answers[question.id] = answer;
			}
			const text = p.questions.map((q) => `${q.id}: ${answers[q.id]?.labels.join(", ")}`).join("\n");
			return versioned({ cancelled: false, answers }, text);
		},
	};
}
