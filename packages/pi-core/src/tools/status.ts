import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { toolMeta, versioned } from "./shared.js";
import { STATUS_PHASES, type StatusPhase, type StatusToolDetails } from "./status-contract.js";

export {
	STATUS_PHASES,
	type StatusKind,
	type StatusPhase,
	type StatusToolDetails,
} from "./status-contract.js";

const statusParams = Type.Object({
	text: Type.String({ minLength: 1, maxLength: 60, description: "Current action, in the user's language." }),
	kind: Type.Optional(Type.Union([Type.Literal("plan"), Type.Literal("update"), Type.Literal("summary")])),
	detail: Type.Optional(Type.String({ maxLength: 400, description: "Public plan or progress note." })),
	next: Type.Optional(Type.String({ maxLength: 160, description: "Next visible action." })),
	phase: Type.Optional(Type.Union(STATUS_PHASES.map((phase) => Type.Literal(phase)))),
});

/** Live status tool; hosts render its details by tool name, and terminal Pi updates `ctx.ui.setStatus`. */
export function makeStatusTool(): ToolDefinition<typeof statusParams> {
	return {
		name: "set_status",
		label: "Set Live Status",
		description:
			"Update the user-visible live status: a short plan/update before a substantial tool batch, a summary after it. Concrete and present-tense; no hidden reasoning, conclusions, confidence or percentages; no status-only loops.",
		promptSnippet: "set_status({text, kind?, phase?, detail?, next?})",
		parameters: statusParams,
		...toolMeta(true),
		defaultActive: false,
		execute: async (_id, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<StatusToolDetails>> => {
			const status = params.text.replaceAll(/\s+/g, " ").trim();
			if (!status) throw new Error("set_status text must not be empty");
			if (ctx.hasUI && typeof ctx.ui?.setStatus === "function") {
				ctx.ui.setStatus("pi-core", status);
			}
			const detail = params.detail?.trim();
			const next = params.next?.trim();
			return versioned(
				{
					status,
					phase: (params.phase ?? "other") as StatusPhase,
					uiOnly: true as const,
					...(params.kind ? { kind: params.kind } : {}),
					...(detail ? { detail } : {}),
					...(next ? { next } : {}),
				},
				`Status updated: ${status}`,
			);
		},
	};
}
