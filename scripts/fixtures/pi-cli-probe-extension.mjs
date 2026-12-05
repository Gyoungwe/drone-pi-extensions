// Scripted model for scripts/pi-cli-extensions.mjs: the real Pi CLI runs a normal agent turn,
// but the "model" is Pi's faux provider. The first reply calls the probed read-only tools, the
// second reports each tool result so the parent script can assert on stdout. No network.
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

const calls = JSON.parse(process.env.PI_CLI_PROBE_CALLS ?? "[]");
const activate = JSON.parse(process.env.PI_CLI_PROBE_ACTIVATE ?? "[]");

function report(context) {
	const lines = context.messages
		.filter((message) => message.role === "toolResult")
		.map((message) => {
			const text = message.content.map((part) => part.text ?? "").join("");
			return `PROBE ${message.toolName} error=${message.isError} ${text.replaceAll(/\s+/g, " ").slice(0, 160)}`;
		});
	return fauxAssistantMessage(fauxText(lines.join("\n")));
}

export default function piCliProbe(pi) {
	const core = createFauxCore({ api: "pi-cli-probe", provider: "pi-cli-probe", models: [{ id: "probe" }] });
	core.setResponses([
		fauxAssistantMessage(
			calls.map((call) => fauxToolCall(call.name, call.arguments)),
			{ stopReason: "toolUse" },
		),
		report,
	]);
	if (activate.length > 0) {
		pi.on("session_start", () => {
			pi.setActiveTools([...new Set([...pi.getActiveTools(), ...activate])]);
		});
	}
	pi.registerProvider("pi-cli-probe", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "probe",
		api: core.api,
		streamSimple: core.streamSimple,
		models: core.models.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) => ({
			id,
			name,
			reasoning,
			input,
			cost,
			contextWindow,
			maxTokens,
		})),
	});
}
