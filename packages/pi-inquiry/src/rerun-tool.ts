import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ArtifactRecord } from "./models.js";
import { RERUN_TOOL, type RerunExecutorPort } from "./runtime-rerun.js";

/**
 * Rerun executor over the harness compute tool (README "Rerun"). The call goes through
 * `ctx.executeTool()`, so Pi's validation, hooks and permission checks apply to it as to a model call.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function call(context: ExtensionToolContext, args: Record<string, unknown>, signal: AbortSignal) {
	const outcome = await context.executeTool(RERUN_TOOL, { v: 1, ...args }, { signal });
	const text = outcome.result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
	if (outcome.isError) throw new Error(`${RERUN_TOOL} failed: ${text || "no detail"}`);
	const details: unknown = outcome.result.details;
	if (!isRecord(details) || details.v !== 1) throw new Error(`${RERUN_TOOL} returned no v1 details`);
	return details;
}

export function computeRerunExecutor(context: ExtensionToolContext): RerunExecutorPort | undefined {
	if (!context.tools.some((tool) => tool.name === RERUN_TOOL)) return;
	return {
		async submit(provenance, signal) {
			const details = await call(context, { action: "submit", provenance }, signal);
			if (typeof details.jobId !== "string" || !details.jobId.trim())
				throw new Error(`${RERUN_TOOL} submit returned no jobId`);
			return { jobId: details.jobId };
		},
		async collect(rerun, signal) {
			const details = await call(context, { action: "collect", rerun }, signal);
			if (typeof details.error === "string") return { error: details.error };
			if (isRecord(details.artifact)) return { artifact: details.artifact as unknown as ArtifactRecord };
			throw new Error(`${RERUN_TOOL} collect returned neither artifact nor error`);
		},
	};
}
