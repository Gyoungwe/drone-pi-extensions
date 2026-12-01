import type { DroneHostPort } from "@gyoungwe/plugin-api";
import type { AskQuestion, AskRequest, AskResponse } from "./contracts";
import { registerDroneCommands } from "./drone-commands";
import { registerNativeTaskReadback } from "./native-task-readback";
import { createTaskApplication } from "./task-runtime/owner.js";
import { type AskUserToolDeps, makeAskUserTool } from "./tools/ask-user";
import { makeDeliverFilesTool } from "./tools/deliver-files";
import { makeMemorySaveTool } from "./tools/memory-save";
import { makeStatusTool } from "./tools/status";
import { makeTodoTool } from "./tools/todo";
import { registerPiWorkbench } from "./workbench";

/** The deliberately small host seam used by pi-core. */
export type PiCoreHostPort = Pick<DroneHostPort, "host" | "capabilities" | "requestAuthorization">;

export interface PiCoreContext {
	readonly cwd?: string;
	readonly hasUI?: boolean;
	readonly sessionManager?: { getSessionId(): string };
	readonly signal?: AbortSignal;
	readonly ui?: {
		select?: (
			title: string,
			options: string[],
			settings?: { signal?: AbortSignal },
		) => Promise<string | undefined>;
		input?: (
			title: string,
			placeholder?: string,
			settings?: { signal?: AbortSignal },
		) => Promise<string | undefined>;
	};
}

export interface PiCoreRegistrationOptions {
	/** Desktop injects its existing ask gate through this callback. */
	ask?: AskUserToolDeps["ask"];
	/** Optional host contract for capability checks and task authorization. */
	host?: PiCoreHostPort;
}

function summarizeQuestion(question: AskQuestion): string {
	const options = question.options.map((option) => option.label).join(" / ");
	return options ? `${question.prompt}\n${options}` : question.prompt;
}

/** Native Pi fallback for the structured ask_user tool. */
async function askWithNativeUi(
	request: Omit<AskRequest, "id" | "sessionId">,
	signal: AbortSignal | undefined,
	ctx: PiCoreContext | undefined,
): Promise<AskResponse> {
	if (!ctx?.ui?.select && !ctx?.ui?.input) return { kind: "cancel" };
	const answers: Record<string, { values: string[] }> = {};
	for (const question of request.questions) {
		if (signal?.aborted) return { kind: "cancel" };
		if (question.type === "text") {
			const value = await ctx.ui?.input?.(question.prompt, "Type your answer", { signal });
			if (value?.trim()) answers[question.id] = { values: [value.trim()] };
			continue;
		}
		const selected = await ctx.ui?.select?.(
			`${question.label || question.id}\n\n${summarizeQuestion(question)}`,
			question.options.map((option) => option.label),
			{ signal },
		);
		if (selected) {
			const option = question.options.find((candidate) => candidate.label === selected);
			if (option) answers[question.id] = { values: [option.value] };
		}
	}
	return { kind: "answer", mode: "submit", answers };
}

/**
 * Register the portable core tools and task runtime on a Pi extension host.
 * Existing Desktop hosts can pass `ask`; native Pi hosts use `ctx.ui`.
 */
export function registerPiCore(pi: any, options: PiCoreRegistrationOptions = {}) {
	if (options.host) {
		const capabilities = options.host.capabilities();
		if (!capabilities.capabilities.includes("requestAuthorization"))
			throw new Error("pi-core host must provide requestAuthorization");
	}
	let activeContext: PiCoreContext | undefined;
	const rememberContext = (_event: unknown, context: PiCoreContext) => {
		activeContext = context;
	};
	pi.on?.("session_start", rememberContext);
	pi.on?.("session_tree", rememberContext);
	pi.on?.("session_shutdown", () => {
		activeContext = undefined;
	});

	const taskOwner = createTaskApplication();
	const journal = taskOwner.attach(pi);
	if (options.host?.host !== "drone-desktop" && process.env.DRONE_TASK_WORKBENCH !== "off")
		registerNativeTaskReadback(pi, journal, () => activeContext);
	registerDroneCommands(pi, {
		hostKind: options.host?.host === "drone-desktop" ? "drone-desktop" : "native-pi",
	});
	const ask =
		options.ask ||
		((request, signal, context) =>
			askWithNativeUi(request, signal, (context as PiCoreContext | undefined) || activeContext));
	pi.registerTool(makeAskUserTool({ ask }));
	pi.registerTool(makeStatusTool());
	pi.registerTool(makeTodoTool());
	pi.registerTool(makeDeliverFilesTool());
	pi.registerTool(makeMemorySaveTool() as any);
	registerPiWorkbench(pi);
	return {
		host: options.host,
		tools: ["ask_user", "set_status", "todo", "deliver_files", "memory_save"],
	};
}

export type {
	AskAnswer,
	AskDecision,
	AskDecisionProposal,
	AskOption,
	AskQuestion,
	AskQuestionType,
	AskRecommendation,
	AskRecommendationConfidence,
	AskRequest,
	AskRequestKind,
	AskResponse,
	TodoItem,
	TodoStatus,
} from "./contracts";
export {
	askDecisionHash,
	MAX_DELIVERED_FILES,
	TODO_TOOL_NAME,
} from "./contracts";
export {
	buildDoctorReport,
	buildExampleReport,
	DRONE_COMMAND_SCHEMA_VERSION,
	PI_CORE_PACKAGE_VERSION,
	PI_HOST_RANGE,
	parseExampleArgs,
	registerDroneCommands,
} from "./drone-commands";
export { forgetMemory, memoryIndexPrompt, writeMemory } from "./memory";
export { makeAskUserTool } from "./tools/ask-user";
export { deliverFilesParams, makeDeliverFilesTool } from "./tools/deliver-files";
export { MEMORY_SAVE_TOOL, makeMemorySaveTool } from "./tools/memory-save";
export { makeStatusTool } from "./tools/status";
export { formatTodoList, makeTodoTool, normalizeTodos } from "./tools/todo";
export {
	emptyWorkbenchSnapshot,
	type PiToolRegistrar,
	registerPiWorkbench,
	type TaskState,
	type WorkbenchMemory,
	type WorkbenchSnapshot,
	WorkbenchStore,
	type WorkbenchTask,
} from "./workbench";

export default registerPiCore;
