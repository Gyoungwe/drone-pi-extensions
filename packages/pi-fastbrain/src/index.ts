import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { openConfig } from "./config.js";
import { createDecisionPoint } from "./decisions/decision-point.js";
import { listen } from "./decisions/feedback.js";
import { isObj } from "./decisions/parser.js";
import { isDecisionQuestionId } from "./decisions/questions.js";
export default function fastbrain(pi: ExtensionAPI) {
	const cfg = openConfig(getAgentDir);
	const point = createDecisionPoint({ agentDir: getAgentDir });
	const off = listen(pi.events, point);
	const stop = pi.events.on("pi-fastbrain:decide/v1", (raw) => {
		if (
			!isObj(raw) ||
			typeof raw.question !== "string" ||
			!isDecisionQuestionId(raw.question) ||
			!isObj(raw.input) ||
			typeof raw.answer !== "function"
		)
			return;
		raw.answer(point.decide({ question: raw.question, input: raw.input }));
	});
	pi.on("before_agent_start", async (e) => {
		if (!("prompt" in e)) return;
		const result = await point
			.decide({ question: "bot-dispatch.v1", input: { request: e.prompt } })
			.catch(() => undefined);
		const route = result?.verdicts.route?.value;
		if (result?.source === "model" && route && route !== "none")
			return { systemPrompt: `${e.systemPrompt}\nSuggested research route: ${route}` };
	});
	pi.registerCommand("fastbrain", {
		description: "Select local, jev or off",
		handler: async (_, ctx) => {
			const mode = await ctx.ui.select("Task assistance", ["off", "local", "jev"]);
			if (!mode) return;
			if (mode === "jev" && !(await cfg.read()).keySet) {
				ctx.ui.notify("Set a Jev key through pi-fastbrain/config first", "warning");
				return;
			}
			if (mode === "off" || mode === "local" || mode === "jev")
				await cfg.setMode(mode === "off" ? null : mode);
		},
	});
	pi.on("session_shutdown", async () => {
		stop();
		off();
	});
}
