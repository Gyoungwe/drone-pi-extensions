import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createKnowledgeConfigApi } from "./core/config.js";
import { createKnowledgeRuntime } from "./core/knowledge-runtime.js";
import { createKnowledgeRuntimeHost } from "./core/runtime-host.js";
import { resolveHostLocalEmbedder } from "./core/semantic-provider.js";
import { defaultAgentDirectory, knowledgeDataDirectory } from "./core/settings.js";
import {
	configureWorker,
	createNativeSession,
	registerSpecialistRunner,
} from "./extension/knowledge-extension.js";
import { createHostWrite, registerReadTopic } from "./extension/read-topic.js";
import {
	answerSessionAttach,
	type KnowledgeSessionHandle,
	SESSION_BRAND,
} from "./extension/session-attach.js";
import { readOnlyPi } from "./extension/tool-meta.js";
import { createWriterSlot } from "./extension/write-ports.js";

/**
 * Read-only entry (`dist/index.readonly.mjs`): it owns the runtime and the session — search, read,
 * cite, hooks, the `pi-knowledge:read` topic — and never writes. The full entry attaches a writer
 * through the package-private `pi-knowledge:session.attach` topic; bot sessions load only this file.
 */
export default function piKnowledgeReadOnly(pi: ExtensionAPI): void {
	const config = createKnowledgeConfigApi(undefined, knowledgeDataDirectory(defaultAgentDirectory()), {
		settings: () => pi.getSettings(),
	});
	const writer = createWriterSlot();
	const runtimeHost = createKnowledgeRuntimeHost();
	runtimeHost.configureKnowledgeRuntime({
		resolveLocalEmbedder: () => resolveHostLocalEmbedder(pi.events),
	});
	const owner = createKnowledgeRuntime(config, runtimeHost, writer);
	configureWorker(owner);
	const session = createNativeSession(owner);
	session.extension(readOnlyPi(pi));
	registerSpecialistRunner(pi, owner);
	const handle: KnowledgeSessionHandle = {
		[SESSION_BRAND]: true,
		attachWriter: (ports) => writer.attach(ports),
		execute: async (name, id, params, signal, update, ctx) =>
			session.writeTool(name).execute(id, params, signal, update, ctx),
		command: async (name, args, ctx) => session.command(name).handler(args, ctx),
		hostWrite: createHostWrite(owner),
	};
	const stopAttach = answerSessionAttach(pi.events, handle);
	const stopRead = registerReadTopic(pi.events, owner);
	pi.on("session_shutdown", async () => {
		stopAttach();
		stopRead();
		await owner.dispose();
	});
}
