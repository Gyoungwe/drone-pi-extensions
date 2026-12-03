import {
	createKnowledgeConfigApi,
	type KnowledgeBinding,
	type KnowledgeConfigApi,
} from "../../src/core/config.js";
import { createKnowledgeWritePorts } from "../../src/extension/full-write-ports.js";
import { createWriterSlot, type WriterSlot } from "../../src/extension/write-ports.js";

export interface TestBindingInput {
	vault: string;
	profile?: string;
	depositMode?: string;
	subagentPolicy?: string;
}

export type TestKnowledgeConfig = KnowledgeConfigApi & {
	/** Point `pi-knowledge.dir` (and the other binding settings) at a Vault and return the binding. */
	saveKnowledgeBinding(input: TestBindingInput): Promise<KnowledgeBinding>;
	/** Mutable `pi-knowledge` settings object, as a Pi settings file would hold it. */
	readonly own: Record<string, unknown>;
};

/** A config owner whose Pi settings live in memory and whose environment is empty. */
export function settingsConfig(directory: string | null): TestKnowledgeConfig {
	const own: Record<string, unknown> = {};
	const config = createKnowledgeConfigApi(undefined, directory, {
		settings: () => ({ "pi-knowledge": { ...own } }),
		env: {},
	});
	return Object.assign(config, {
		own,
		async saveKnowledgeBinding({ vault, ...rest }: TestBindingInput) {
			Object.assign(own, { dir: vault, ...rest });
			const binding = await config.readKnowledgeBinding({ fresh: true });
			if (!binding) throw new Error("test binding was not derived");
			return binding;
		},
	});
}

/** A writer slot with the full entry's local write ports attached, as when both entries load. */
export function attachedWriter(config: KnowledgeConfigApi): WriterSlot {
	const writer = createWriterSlot();
	writer.attach(createKnowledgeWritePorts(config));
	return writer;
}
