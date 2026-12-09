import { writeAnswerMetrics } from "../core/answer-metrics-write.js";
import { mutateVaultCategoryRegistry } from "../core/category-registry-write.js";
import type { KnowledgeConfigApi } from "../core/config.js";
import type { TidyPlan } from "../core/kb-tidy-catalog.js";
import { applyModeBMigration, rollbackModeBMigration } from "../core/kb-tidy-mode-b-apply.js";
import { createTidyStore } from "../core/kb-tidy-store.js";
import { runNavigationMaintenance } from "../core/maintenance.js";
import { createKnowledgeRuntimeHost } from "../core/runtime-host.js";
import { createSpecialistDelivery } from "../core/specialist-delivery.js";
import { localTopicMemoryStorage } from "../core/topic-memory-store.js";
import { writeTopicDocument } from "../core/topic-memory-write.js";
import { createLocalWikiReviewPorts } from "../core/wiki-review-node.js";
import { createNodeTidyVault } from "../tidy/tidy-node.js";
import type { KnowledgeWritePorts } from "./write-ports.js";

/** The full entry's writer: every node:fs write the package performs lives behind these ports. */
export function createKnowledgeWritePorts(config: KnowledgeConfigApi): KnowledgeWritePorts {
	const wiki = createLocalWikiReviewPorts(config);
	return {
		topicStorage: localTopicMemoryStorage(config.knowledgeDirectory(), writeTopicDocument),
		wiki,
		saveSpecialistExplainer: createSpecialistDelivery(createKnowledgeRuntimeHost(), config)
			.saveSpecialistExplainer,
		runNavigationMaintenance,
		async writeAnswerMetrics(value, expectedVersion) {
			const directory = config.knowledgeDirectory();
			if (!directory) throw new Error("No pi-knowledge data directory");
			await writeAnswerMetrics(directory, value, expectedVersion);
		},
		// Plain Pi has no undoable batch-move port, so moves stay suggestions.
		tidyVault: (vault) => createNodeTidyVault(vault),
		modeBApply: applyModeBMigration,
		modeBUndo: rollbackModeBMigration,
		mutateCategories: mutateVaultCategoryRegistry,
		async stageTidyPlan(vaultId, plan) {
			const staged = await createTidyStore(wiki.state, vaultId).stage(plan as TidyPlan, Date.now());
			return { ...staged.summary, staged: true, alreadyStaged: staged.alreadyStaged };
		},
	};
}
