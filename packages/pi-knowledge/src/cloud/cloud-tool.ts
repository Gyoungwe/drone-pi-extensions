import { NAMESPACE } from "../extension/tool-meta.js";
import { type CloudDependencies, type CloudRequest, runCloudAction } from "./cloud-service.js";

const previewSchema = {
	type: "object",
	properties: {
		path: { type: "string" },
		localHash: { type: ["string", "null"] },
		remoteHash: { type: ["string", "null"] },
		remoteVersion: { type: ["string", "null"] },
	},
	required: ["path", "localHash", "remoteHash", "remoteVersion"],
	additionalProperties: false,
} as const;

export const CLOUD_TOOL = {
	name: "knowledge_cloud_sync",
	label: "Knowledge · WebDAV sync",
	description:
		"Sync selected Vault notes with the configured WebDAV folder. Actions: status (no network), probe, initialize (create the folder), preview (hashes for paths), pull/push (requires the previews returned by preview; divergent notes need resolution local|remote, which asks the user before overwriting and is refused without a UI). Only Home.md and Wiki/, Library/, Projects/, Inbox/ Markdown notes.（WebDAV云端同步知识库笔记）",
	parameters: {
		type: "object",
		properties: {
			action: { type: "string", enum: ["status", "probe", "initialize", "preview", "pull", "push"] },
			paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 64 },
			previews: { type: "array", items: previewSchema, maxItems: 64 },
			resolution: { type: "string", enum: ["local", "remote"] },
		},
		required: ["action"],
		additionalProperties: false,
	},
	annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
	namespace: NAMESPACE,
	exposure: "deferred",
} as const;

/**
 * Divergent overwrites need the user's yes; without a UI they are refused. The tool's abort signal
 * dismisses the question (a dismissed or timed-out dialog answers false) so an aborted call never hangs on it.
 */
export function overwriteConfirmation(
	ctx: {
		hasUI: boolean;
		ui: { confirm(title: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean> };
	},
	signal: AbortSignal | undefined,
) {
	return (message: string) =>
		ctx.hasUI ? ctx.ui.confirm("WebDAV sync", message, { signal }) : Promise.resolve(false);
}

/** Execute for the full entry; `details` is `{ v: 1, action, ...outcome }`. */
export async function executeCloudTool(deps: CloudDependencies, params: CloudRequest, signal?: AbortSignal) {
	const details = { v: 1 as const, action: params.action, ...(await runCloudAction(deps, params, signal)) };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}
