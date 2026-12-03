import { relative, sep } from "node:path";
import type { Context } from "./research-loop-tool.js";
import { RESEARCH_DETAILS_VERSION } from "./tool-meta.js";

/**
 * Read receipts as the session branch records them. The two entries share no memory (Pi loads
 * each with its own module instance), so the full entry's deposit tool finds what the read-only
 * entry read in the `details` of earlier `research_read_source` results.
 */

export type BranchRead = {
	source_id: string;
	source_root: string;
	file: string;
	hash: string;
	title: string;
	uri: string;
};

const posix = (path: string) => path.split(sep).join("/");
// Not research-loop-state's helper: that module writes run state, and the read-only entry must not import it.
const recordOf = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Where a read source lives, relative to the workspace, for `research_read_source` details. */
export function workspaceLocation(cwd: string, source: { root: string; path: string }) {
	return { source_root: posix(relative(cwd, source.root)) || ".", file: posix(relative(cwd, source.path)) };
}

type ToolResult = { toolName: string; isError: boolean; details: Record<string, unknown> };

function toolResults(ctx: Context): ToolResult[] {
	const branch = ctx.sessionManager?.getBranch?.();
	if (!Array.isArray(branch)) return [];
	const results: ToolResult[] = [];
	for (const entry of branch) {
		const message = recordOf(recordOf(entry).type === "message" ? recordOf(entry).message : undefined);
		if (message.role !== "toolResult" || typeof message.toolName !== "string") continue;
		const details = recordOf(message.details);
		if (details.v !== RESEARCH_DETAILS_VERSION) continue;
		results.push({ toolName: message.toolName, isError: message.isError === true, details });
	}
	return results;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** The latest successful read of each source in the current branch. */
export function branchReads(ctx: Context): Map<string, BranchRead> {
	const reads = new Map<string, BranchRead>();
	for (const { toolName, isError, details } of toolResults(ctx)) {
		if (toolName !== "research_read_source" || isError) continue;
		const { source_id, source_root, file, hash, title, uri } = details;
		if ([source_id, source_root, file, hash, uri].every(isText) && typeof title === "string")
			reads.set(String(source_id), { source_id, source_root, file, hash, title, uri } as BranchRead);
	}
	return reads;
}

/** Notes written by `research_deposit_research_note` in the current branch. */
export function branchDepositCount(ctx: Context): number {
	return toolResults(ctx).filter(
		(result) =>
			result.toolName === "research_deposit_research_note" &&
			!result.isError &&
			result.details.status === "written",
	).length;
}
