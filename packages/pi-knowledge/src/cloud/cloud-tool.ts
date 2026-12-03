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
		"Sync selected Vault notes with the configured WebDAV folder. Actions: status (no network), probe, initialize (create the folder), preview (hashes for paths), pull/push (requires the previews returned by preview; divergent notes need resolution local|remote). Only Home.md and Wiki/, Library/, Projects/, Inbox/ Markdown notes.",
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
	exposure: "direct",
} as const;

/** Execute for the full entry; `details` is `{ v: 1, action, ...outcome }`. */
export async function executeCloudTool(deps: CloudDependencies, params: CloudRequest, signal?: AbortSignal) {
	const details = { v: 1 as const, action: params.action, ...(await runCloudAction(deps, params, signal)) };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}
