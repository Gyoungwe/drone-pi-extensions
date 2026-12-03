import { join } from "node:path";
import type { KnowledgeBinding } from "../../src/core/config.js";
import { createKnowledgeRuntime, type KnowledgeRuntime } from "../../src/core/knowledge-runtime.js";
import { createKnowledgeRuntimeHost, type KnowledgeRuntimeHost } from "../../src/core/runtime-host.js";
import { acquireKnowledgeWriterLease } from "../../src/core/writer-lease.js";
import { createWriterSlot } from "../../src/extension/write-ports.js";
import { settingsConfig, type TestBindingInput } from "./settings-config.js";

/**
 * One explicit owner per test, replacing the removed module-level service facade: configure the
 * host first, then bind a Vault under `<root>/pi-knowledge`.
 */
export function singleOwner() {
	const state: {
		host: KnowledgeRuntimeHost;
		owner: KnowledgeRuntime | null;
		config: ReturnType<typeof settingsConfig> | null;
	} = { host: createKnowledgeRuntimeHost(), owner: null, config: null };
	const owner = () => {
		if (!state.owner) throw new Error("bind a Vault first");
		return state.owner;
	};
	return {
		configureKnowledgeWorker: (...args: Parameters<KnowledgeRuntimeHost["configureKnowledgeWorker"]>) =>
			state.host.configureKnowledgeWorker(...args),
		configureKnowledgeRuntime: (...args: Parameters<KnowledgeRuntimeHost["configureKnowledgeRuntime"]>) =>
			state.host.configureKnowledgeRuntime(...args),
		async bind(root: string, input: TestBindingInput): Promise<KnowledgeBinding> {
			const data = join(root, "pi-knowledge");
			if (!state.config) {
				const config = settingsConfig(data);
				state.config = config;
				state.owner = createKnowledgeRuntime(config, state.host, createWriterSlot(), {}, (lease) =>
					acquireKnowledgeWriterLease(lease, join(data, "leases"), data),
				);
			}
			return state.config.saveKnowledgeBinding(input);
		},
		getKnowledgeService: (binding?: KnowledgeBinding) => owner().services.getKnowledgeService(binding),
		async closeKnowledgeServices() {
			await state.owner?.services.closeKnowledgeServices();
		},
		async dispose() {
			const owner = state.owner;
			Object.assign(state, { host: createKnowledgeRuntimeHost(), owner: null, config: null });
			await owner?.dispose();
		},
	};
}
