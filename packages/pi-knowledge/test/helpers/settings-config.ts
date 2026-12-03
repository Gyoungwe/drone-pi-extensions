import {
	createKnowledgeConfigApi,
	type KnowledgeBinding,
	type KnowledgeConfigApi,
	readKnowledgeBinding,
} from "../../src/core/config.js";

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

/** Module-level (0.2 facade) callers read the environment: point it at a data directory and Vault. */
export async function bindEnvironmentVault(
	agentDir: string,
	input: TestBindingInput,
): Promise<KnowledgeBinding> {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_KNOWLEDGE_DIR = input.vault;
	if (input.subagentPolicy) process.env.PI_KNOWLEDGE_SUBAGENT_POLICY = input.subagentPolicy;
	const binding = await readKnowledgeBinding({ fresh: true });
	if (!binding) throw new Error("environment binding was not derived");
	return binding;
}

export function clearEnvironmentVault(): void {
	for (const name of ["PI_CODING_AGENT_DIR", "PI_KNOWLEDGE_DIR", "PI_KNOWLEDGE_SUBAGENT_POLICY"])
		delete process.env[name];
}
