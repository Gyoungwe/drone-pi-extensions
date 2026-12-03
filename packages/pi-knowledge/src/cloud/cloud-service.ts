import type { KnowledgeConfigApi } from "../core/config.js";
import { CloudError, type CloudNote, CloudService, LEGACY_WEBDAV_FOLDER } from "./cloud.js";
import {
	CLOUD_UNCONFIGURED_HINT,
	cloudSettings,
	type EventBusLike,
	resolveCredential,
} from "./cloud-config.js";
import { createFetchCloudHttp, createNodeCloudVault } from "./cloud-node.js";
import { type CloudSyncPreview, syncCloudNotes } from "./cloud-sync.js";

export type CloudAction = "status" | "probe" | "initialize" | "preview" | "pull" | "push";

export interface CloudRequest {
	action: CloudAction;
	paths?: string[];
	previews?: CloudSyncPreview[];
	resolution?: "local" | "remote";
}

export interface CloudDependencies {
	config: Pick<KnowledgeConfigApi, "readKnowledgeBinding">;
	events: EventBusLike;
	settings(): unknown;
	env?: NodeJS.ProcessEnv;
}

/** Settings and credential presence only; never contacts the server. */
async function cloudStatus(deps: CloudDependencies) {
	const settings = cloudSettings(deps.settings(), deps.env);
	if (!settings.endpoint)
		return { status: "not_configured", reason: "not_configured", hint: CLOUD_UNCONFIGURED_HINT };
	const credential = await resolveCredential(deps.events, settings, settings.endpoint);
	return credential
		? { status: "available", endpoint: settings.endpoint, credentialSource: credential.source, reason: null }
		: {
				status: "not_configured",
				endpoint: settings.endpoint,
				reason: "not_configured",
				hint: CLOUD_UNCONFIGURED_HINT,
			};
}

async function connect(deps: CloudDependencies, signal?: AbortSignal): Promise<CloudService> {
	const settings = cloudSettings(deps.settings(), deps.env);
	if (!settings.endpoint) throw new CloudError("not_configured");
	const resolved = await resolveCredential(deps.events, settings, settings.endpoint);
	if (!resolved) throw new CloudError("not_configured");
	const http = createFetchCloudHttp(settings.endpoint.replace(/\/+$/, ""), resolved.credential, signal);
	const cloud = new CloudService({ http, endpoint: settings.endpoint, folder: settings.folder ?? undefined });
	// An unset folder keeps reading the pre-1.0 Drone folder when only that one exists (until 2.0).
	if (settings.folder || (await cloud.hasFolder()) || !(await cloud.hasFolder(LEGACY_WEBDAV_FOLDER)))
		return cloud;
	return new CloudService({ http, endpoint: settings.endpoint, folder: LEGACY_WEBDAV_FOLDER });
}

async function previews(cloud: CloudService, deps: CloudDependencies, paths: string[]) {
	const binding = await deps.config.readKnowledgeBinding({ fresh: true });
	if (!binding) throw new CloudError("not_configured");
	const vault = createNodeCloudVault(deps.config);
	const items: CloudSyncPreview[] = [];
	for (const path of paths) {
		const local = await vault.readNote(binding.vault, path).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		const remote: CloudNote | null = await cloud.read(path).catch((error: unknown) => {
			if (error instanceof CloudError && error.code === "not_found") return null;
			throw error;
		});
		items.push({
			path,
			localHash: local?.hash ?? null,
			remoteHash: remote?.hash ?? null,
			remoteVersion: remote?.version ?? null,
		});
	}
	return { folder: cloud.folder, previews: items };
}

/** One WebDAV action. Domain failures come back as `{ status: "failed", reason }`, never as raw transport text. */
export async function runCloudAction(deps: CloudDependencies, request: CloudRequest, signal?: AbortSignal) {
	if (request.action === "status") return cloudStatus(deps);
	try {
		const cloud = await connect(deps, signal);
		if (request.action === "probe")
			return { status: "ok", folder: cloud.folder, result: await cloud.probe() };
		if (request.action === "initialize")
			return { status: "ok", folder: cloud.folder, result: await cloud.initialize() };
		const paths = request.paths ?? [];
		if (request.action === "preview") return { status: "ok", ...(await previews(cloud, deps, paths)) };
		const binding = await deps.config.readKnowledgeBinding({ fresh: true });
		if (!binding) throw new CloudError("not_configured");
		const result = await syncCloudNotes(
			cloud,
			{
				mode: request.action,
				bindingRevision: binding.revision,
				paths,
				previews: request.previews,
				resolution: request.resolution,
			},
			createNodeCloudVault(deps.config),
		);
		return { status: "ok", folder: cloud.folder, result };
	} catch (error) {
		if (!(error instanceof CloudError)) throw error;
		return {
			status: "failed",
			reason: error.code,
			...(error.code === "not_configured" ? { hint: CLOUD_UNCONFIGURED_HINT } : {}),
		};
	}
}
