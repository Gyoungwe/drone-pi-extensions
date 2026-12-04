import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AskAnswerInput, AskHostResponse, AskQuestion } from "./ask-user-contract.js";

type Ui = ExtensionContext["ui"];

interface QuestionnaireState {
	qIndex: number;
	cursor: number;
	editing: boolean;
	draft: string;
	selections: Map<string, Set<string>>;
	customTexts: Map<string, string>;
}

function rowCount(q: AskQuestion): number {
	if (q.type === "text") return 1;
	return q.options.length + (q.allowCustomText === false ? 0 : 1);
}

function initialState(questions: readonly AskQuestion[]): QuestionnaireState {
	return {
		qIndex: 0,
		cursor: 0,
		editing: questions[0]?.type === "text",
		draft: "",
		selections: new Map(),
		customTexts: new Map(),
	};
}

function collectAnswers(questions: readonly AskQuestion[], state: QuestionnaireState): AskHostResponse {
	const answers: Record<string, AskAnswerInput> = {};
	for (const q of questions) {
		const values = [...(state.selections.get(q.id) ?? [])];
		const customText = state.customTexts.get(q.id)?.trim() || undefined;
		if (values.length || customText) {
			answers[q.id] = { ...(values.length ? { values } : {}), ...(customText ? { customText } : {}) };
		}
	}
	return { kind: "answer", mode: "submit", answers };
}

function renderQuestion(
	title: string | undefined,
	questions: readonly AskQuestion[],
	state: QuestionnaireState,
): string[] {
	const q = questions[state.qIndex];
	if (!q) return [];
	const lines: string[] = [];
	if (title) lines.push(title);
	const header = questions.length > 1 ? `[${state.qIndex + 1}/${questions.length}] ${q.label}` : q.label;
	lines.push(`${header}: ${q.prompt}`);
	if (q.recommendation) lines.push(`Recommended: ${q.recommendation.value} — ${q.recommendation.reason}`);
	if (q.type === "text") {
		lines.push(`> ${state.draft || state.customTexts.get(q.id) || ""}_`);
		lines.push("Enter: confirm · Tab: next · Esc: cancel");
		return lines;
	}
	const picked = state.selections.get(q.id) ?? new Set<string>();
	q.options.forEach((opt, index) => {
		const pointer = index === state.cursor ? ">" : " ";
		const mark =
			q.type === "multi" ? (picked.has(opt.value) ? "[x]" : "[ ]") : picked.has(opt.value) ? "(*)" : "( )";
		const rec = opt.recommended ? " (recommended)" : "";
		const desc = opt.description ? ` — ${opt.description}` : "";
		lines.push(`${pointer} ${mark} ${opt.label ?? opt.value}${rec}${desc}`);
	});
	if (q.allowCustomText !== false) {
		const pointer = state.cursor === q.options.length ? ">" : " ";
		const text = state.editing ? `${state.draft}_` : state.customTexts.get(q.id) || "(type custom answer)";
		lines.push(`${pointer} Other: ${text}`);
	}
	const activePreview = q.options[state.cursor]?.preview;
	if (activePreview) lines.push(`Preview: ${activePreview}`);
	const hint =
		q.type === "multi"
			? "↑/↓: move · Space: toggle · Enter: next/submit · Tab: switch · Esc: cancel"
			: "↑/↓: move · Enter: select/submit · Tab: switch · Esc: cancel";
	lines.push(hint);
	return lines;
}

function switchQuestion(questions: readonly AskQuestion[], state: QuestionnaireState, delta: number) {
	state.qIndex = (state.qIndex + delta + questions.length) % questions.length;
	state.cursor = 0;
	const q = questions[state.qIndex];
	state.editing = q?.type === "text";
	state.draft = q ? (state.customTexts.get(q.id) ?? "") : "";
}

function handleTextEdit(
	data: string,
	q: AskQuestion,
	questions: readonly AskQuestion[],
	state: QuestionnaireState,
	finish: (res: AskHostResponse) => void,
) {
	if (data === "\x1b") {
		if (q.type === "text") finish({ kind: "cancel" });
		else state.editing = false;
		return;
	}
	if (data === "\r" || data === "\n") {
		const value = state.draft.trim();
		if (value) state.customTexts.set(q.id, value);
		else state.customTexts.delete(q.id);
		state.editing = false;
		if (state.qIndex + 1 < questions.length) switchQuestion(questions, state, 1);
		else finish(collectAnswers(questions, state));
		return;
	}
	if (data === "\x7f" || data === "\b") {
		state.draft = state.draft.slice(0, -1);
		return;
	}
	if (data.length >= 1 && data >= " ") state.draft += data;
}

function handleChoiceInput(
	data: string,
	q: AskQuestion,
	questions: readonly AskQuestion[],
	state: QuestionnaireState,
	finish: (res: AskHostResponse) => void,
) {
	const total = rowCount(q);
	if (data === "\x1b[A") state.cursor = (state.cursor - 1 + total) % total;
	else if (data === "\x1b[B") state.cursor = (state.cursor + 1) % total;
	else if (data === "\t" || data === "\x1b[C") switchQuestion(questions, state, 1);
	else if (data === "\x1b[D") switchQuestion(questions, state, -1);
	else if (data === " " && q.type === "multi" && state.cursor < q.options.length) {
		const set = state.selections.get(q.id) ?? new Set<string>();
		const value = q.options[state.cursor]?.value;
		if (value) {
			if (set.has(value)) set.delete(value);
			else set.add(value);
			state.selections.set(q.id, set);
		}
	} else if (data === "\r" || data === "\n") {
		if (state.cursor === q.options.length && q.allowCustomText !== false) {
			state.editing = true;
			state.draft = state.customTexts.get(q.id) ?? "";
			return;
		}
		if (q.type !== "multi") {
			const value = q.options[state.cursor]?.value;
			if (value) state.selections.set(q.id, new Set([value]));
		}
		if (state.qIndex + 1 < questions.length) switchQuestion(questions, state, 1);
		else finish(collectAnswers(questions, state));
	}
}

/**
 * Interactive multi-question TUI fallback using `ctx.ui.custom`.
 * Returns `undefined` only when the environment stubbed `custom()` without invoking the factory.
 */
export async function askViaTuiCustom(
	ui: Ui,
	title: string | undefined,
	questions: readonly AskQuestion[],
	signal?: AbortSignal,
): Promise<AskHostResponse | undefined> {
	if (signal?.aborted) return { kind: "cancel", reason: "aborted" };
	let factoryCalled = false;
	const result = await ui.custom<AskHostResponse | undefined>((tui, _theme, _kb, done) => {
		factoryCalled = true;
		const state = initialState(questions);
		let closed = false;
		const finish = (response: AskHostResponse) => {
			if (closed) return;
			closed = true;
			signal?.removeEventListener("abort", onAbort);
			done(response);
		};
		const onAbort = () => finish({ kind: "cancel", reason: "aborted" });
		signal?.addEventListener("abort", onAbort, { once: true });
		return {
			render: () => renderQuestion(title, questions, state),
			invalidate: () => undefined,
			handleInput(data: string) {
				if (closed) return;
				if (data === "\x03") return finish({ kind: "cancel" });
				const q = questions[state.qIndex];
				if (!q) return;
				if (state.editing) handleTextEdit(data, q, questions, state, finish);
				else if (data === "\x1b") finish({ kind: "cancel" });
				else handleChoiceInput(data, q, questions, state, finish);
				tui?.requestRender?.();
			},
			dispose: () => signal?.removeEventListener("abort", onAbort),
		};
	});
	if (!factoryCalled && result === undefined) return undefined;
	return result ?? { kind: "cancel" };
}
