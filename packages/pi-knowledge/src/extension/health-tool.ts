import { result } from "../core/extension-helpers.js";
import { HEALTH_CATEGORIES } from "../core/kb-health-catalog.js";

export const HEALTH_TOOL = "knowledge_health_check";

export interface HealthToolInput {
	section?: "findings" | "index-problems";
	category?: (typeof HEALTH_CATEGORIES)[number];
	offset?: number;
	limit?: number;
}

/** Runs one read-only pass for the caller's project; the index service owns the Vault reads. */
export type HealthToolRun = (input: HealthToolInput, context: unknown) => Promise<object>;

/**
 * The read-only Vault health check. The knowledge bot and the main session both call it; the
 * report (`knowledge-health/1`) is also the input of the later tidy plan.
 */
export function registerHealthTool(pi: { registerTool(tool: object): void }, run: HealthToolRun): void {
	pi.registerTool({
		name: HEALTH_TOOL,
		label: "Knowledge · health check",
		drone: { readOnly: true, capabilities: ["knowledge"] },
		description: [
			"Read-only health check of the bound knowledge Vault. Returns whole-Vault counts per category",
			"and one page of findings (path, reason, consequence, whether the first tidy release can fix it).",
			"section=index-problems pages through every index read failure instead.",
		].join(" "),
		parameters: {
			type: "object",
			properties: {
				section: { type: "string", enum: ["findings", "index-problems"] },
				category: { type: "string", enum: [...HEALTH_CATEGORIES] },
				offset: { type: "integer", minimum: 0 },
				limit: { type: "integer", minimum: 1, maximum: 100 },
			},
			additionalProperties: false,
		},
		async execute(
			_id: string,
			input: HealthToolInput,
			_signal: AbortSignal,
			_update: unknown,
			context: unknown,
		) {
			return result(await run(input ?? {}, context));
		},
	});
}

/** The index request for one tool call. */
export function healthRequest(input: HealthToolInput, project: string | null) {
	const page = { offset: input.offset ?? 0, limit: input.limit ?? 50 };
	return input.section === "index-problems"
		? { op: "problems", args: page }
		: { op: "health", args: { ...page, project, ...(input.category ? { category: input.category } : {}) } };
}
