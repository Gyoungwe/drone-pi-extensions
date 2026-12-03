import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CloudRequest } from "./cloud/cloud-service.js";
import { CLOUD_TOOL, executeCloudTool, overwriteConfirmation } from "./cloud/cloud-tool.js";
import { createKnowledgeConfigApi } from "./core/config.js";
import { migrateLegacyState } from "./core/legacy-migration.js";
import { defaultAgentDirectory, knowledgeDataDirectory } from "./core/settings.js";
import { createKnowledgeWritePorts } from "./extension/full-write-ports.js";
import { type KnowledgeSessionHandle, requestSessionHandle } from "./extension/session-attach.js";
import { piTool, withMeta, writeAnnotations } from "./extension/tool-meta.js";
import { REVIEW_COMMAND, WRITE_TOOL_SPECS } from "./extension/write-tool-specs.js";
import { registerWriteTopics } from "./extension/write-topics.js";

/** `knowledge_cloud_sync`: WebDAV sync that asks the user before overwriting a divergent note. */
function registerCloudTool(pi: ExtensionAPI, config: ReturnType<typeof createKnowledgeConfigApi>): void {
	pi.registerTool(
		piTool(
			withMeta(
				{
					...CLOUD_TOOL,
					execute: (
						_id: string,
						params: CloudRequest,
						signal: AbortSignal | undefined,
						_update: unknown,
						ctx: ExtensionContext,
					) =>
						executeCloudTool(
							{
								config,
								events: pi.events,
								settings: () => pi.getSettings(),
								confirmOverwrite: overwriteConfirmation(ctx, signal),
							},
							params,
							signal,
						),
				},
				writeAnnotations(CLOUD_TOOL.name),
			),
		),
	);
}

/**
 * Full entry (`dist/index.mjs`): only the tools, command and topics that write. It owns every
 * node:fs write (the writer ports) and borrows the session from the read-only entry, which must be
 * loaded too; it asks lazily and refuses an unbranded or duplicate answer.
 */
export default function piKnowledge(pi: ExtensionAPI): void {
	const dataDir = knowledgeDataDirectory(defaultAgentDirectory());
	const config = createKnowledgeConfigApi(undefined, dataDir, { settings: () => pi.getSettings() });
	const ports = createKnowledgeWritePorts(config);
	const attached: { handle: KnowledgeSessionHandle | null } = { handle: null };
	const session = (): KnowledgeSessionHandle => {
		if (!attached.handle) {
			const handle = requestSessionHandle(pi.events);
			handle.attachWriter(ports);
			attached.handle = handle;
		}
		return attached.handle;
	};
	for (const spec of WRITE_TOOL_SPECS)
		pi.registerTool(
			piTool(
				withMeta(
					{
						...spec,
						execute: async (
							id: string,
							params: unknown,
							signal: AbortSignal | undefined,
							update: unknown,
							ctx: unknown,
						) => session().execute(spec.name, id, params, signal, update, ctx),
					},
					writeAnnotations(spec.name),
				),
			),
		);
	registerCloudTool(pi, config);
	pi.registerCommand(REVIEW_COMMAND.name, {
		description: REVIEW_COMMAND.description,
		handler: async (args, ctx) => {
			await session().command(REVIEW_COMMAND.name, args, ctx);
		},
	});
	const stopTopics = registerWriteTopics(pi.events, session);
	pi.on("session_shutdown", () => stopTopics());
	pi.on("session_start", async (_event, ctx) => {
		// Hook-driven writes (topic memory, automatic Wiki candidates) need the writer from the start.
		try {
			session();
		} catch (error) {
			ctx.ui.notify((error as Error).message, "error");
		}
		const legacy = config.settings().legacyStateDir;
		if (legacy) await migrateLegacyState(legacy, dataDir);
	});
}
