import type { DroneHostPort } from "@gyoungwe/plugin-api";
import { type AskUserToolDeps } from "./tools/ask-user";
/** The deliberately small host seam used by pi-core. */
export type PiCoreHostPort = Pick<DroneHostPort, "host" | "capabilities" | "requestAuthorization">;
export interface PiCoreContext {
    readonly cwd?: string;
    readonly hasUI?: boolean;
    readonly sessionManager?: {
        getSessionId(): string;
    };
    readonly signal?: AbortSignal;
    readonly ui?: {
        select?: (title: string, options: string[], settings?: {
            signal?: AbortSignal;
        }) => Promise<string | undefined>;
        input?: (title: string, placeholder?: string, settings?: {
            signal?: AbortSignal;
        }) => Promise<string | undefined>;
    };
}
export interface PiCoreRegistrationOptions {
    /** Desktop injects its existing ask gate through this callback. */
    ask?: AskUserToolDeps["ask"];
    /** Optional host contract for capability checks and task authorization. */
    host?: PiCoreHostPort;
}
/**
 * Register the portable core tools and task runtime on a Pi extension host.
 * Existing Desktop hosts can pass `ask`; native Pi hosts use `ctx.ui`.
 */
export declare function registerPiCore(pi: any, options?: PiCoreRegistrationOptions): {
    host: PiCoreHostPort | undefined;
    tools: string[];
};
export type { AskAnswer, AskDecision, AskDecisionProposal, AskOption, AskQuestion, AskQuestionType, AskRecommendation, AskRecommendationConfidence, AskRequest, AskRequestKind, AskResponse, TodoItem, TodoStatus, } from "./contracts";
export { askDecisionHash, MAX_DELIVERED_FILES, TODO_TOOL_NAME, } from "./contracts";
export { buildDoctorReport, buildExampleReport, DRONE_COMMAND_SCHEMA_VERSION, PI_CORE_PACKAGE_VERSION, PI_HOST_RANGE, parseExampleArgs, registerDroneCommands, } from "./drone-commands";
export { forgetMemory, memoryIndexPrompt, writeMemory } from "./memory";
export { makeAskUserTool } from "./tools/ask-user";
export { deliverFilesParams, makeDeliverFilesTool } from "./tools/deliver-files";
export { MEMORY_SAVE_TOOL, makeMemorySaveTool } from "./tools/memory-save";
export { makeStatusTool } from "./tools/status";
export { formatTodoList, makeTodoTool, normalizeTodos } from "./tools/todo";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
export type TaskState = "pending" | "in_progress" | "completed" | "blocked";
export interface WorkbenchTask {
    id: string;
    content: string;
    state: TaskState;
    updatedAt: string;
}
export interface WorkbenchMemory {
    id: string;
    title: string;
    body: string;
    createdAt: string;
}
export interface WorkbenchSnapshot {
    tasks: WorkbenchTask[];
    memory: WorkbenchMemory[];
}
export declare const emptyWorkbenchSnapshot: () => WorkbenchSnapshot;
type WorkbenchTool = ToolDefinition<TSchema, unknown, unknown> & {
    drone: {
        capabilities: string[];
        recoverySafe: true;
        externalWrites?: false;
        readOnly?: true;
    };
};
export type PiToolRegistrar = {
    registerTool(tool: WorkbenchTool): void;
};
export declare class WorkbenchStore {
    private readonly tasks;
    private readonly memory;
    constructor(snapshot?: WorkbenchSnapshot);
    plan(items: readonly string[]): WorkbenchTask[];
    update(id: string, state: TaskState): WorkbenchTask;
    snapshot(): WorkbenchSnapshot;
    saveMemory(rawTitle: string, rawBody: string): WorkbenchMemory;
}
export declare function registerPiWorkbench(pi: PiToolRegistrar, options?: {
    store?: WorkbenchStore;
}): {
    readonly tools: readonly ["workbench_plan", "workbench_status", "workbench_todo", "workbench_memory_save"];
    readonly store: WorkbenchStore;
};
export {};
export default registerPiCore;
