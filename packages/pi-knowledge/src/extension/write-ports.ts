import type { CategoryMutationInput, CategoryMutationResult } from "../core/category-registry-write.js";
import type { TidyVaultPorts } from "../core/kb-tidy-apply.js";
import type { applyModeBMigration, rollbackModeBMigration } from "../core/kb-tidy-mode-b-apply.js";
import type { runNavigationMaintenance } from "../core/maintenance.js";
import type { createSpecialistDelivery } from "../core/specialist-delivery.js";
import type { TopicMemoryStorageFactory } from "../core/topic-memory.js";
import { READ_ONLY_WRITE } from "../core/topic-memory-store.js";
import type { WikiReviewPorts } from "../core/wiki-review-ports.js";

/**
 * Everything that writes to disk. Only the full entry builds these (with node:fs); the read-only
 * entry receives them through the session handle and otherwise refuses every write.
 */
export interface KnowledgeWritePorts {
	readonly topicStorage: TopicMemoryStorageFactory;
	readonly wiki: WikiReviewPorts;
	readonly saveSpecialistExplainer: ReturnType<typeof createSpecialistDelivery>["saveSpecialistExplainer"];
	readonly runNavigationMaintenance: typeof runNavigationMaintenance;
	stageTidyPlan(vaultId: string, plan: object): Promise<object>;
	writeAnswerMetrics(value: unknown, expectedVersion: string | null): Promise<void>;
	tidyVault(vault: string, withMoves: boolean): Promise<TidyVaultPorts>;
	readonly modeBApply: typeof applyModeBMigration;
	readonly modeBUndo: typeof rollbackModeBMigration;
	mutateCategories(vault: string, input: CategoryMutationInput): Promise<CategoryMutationResult>;
}

/** The read-only entry's view of the writer: absent until the full entry attaches. */
export interface WriterSlot {
	current(): KnowledgeWritePorts | null;
	require(): KnowledgeWritePorts;
	attach(ports: KnowledgeWritePorts): void;
}

export function createWriterSlot(): WriterSlot {
	const slot: { ports: KnowledgeWritePorts | null } = { ports: null };
	return {
		current: () => slot.ports,
		require() {
			if (!slot.ports) throw new Error(READ_ONLY_WRITE);
			return slot.ports;
		},
		attach(ports) {
			if (slot.ports && slot.ports !== ports)
				throw new Error("Another pi-knowledge writer is already attached");
			slot.ports = ports;
		},
	};
}

/** Review ports whose reads are local and whose writes go to the attached writer. */
export function delegatingWikiPorts(
	reader: {
		state: Pick<WikiReviewPorts["state"], "read" | "list">;
		files: Pick<WikiReviewPorts["files"], "read">;
	},
	writer: WriterSlot,
): WikiReviewPorts {
	return {
		state: {
			read: reader.state.read,
			list: reader.state.list,
			write: (...args) => writer.require().wiki.state.write(...args),
			remove: (...args) => writer.require().wiki.state.remove(...args),
		},
		files: {
			read: reader.files.read,
			write: (...args) => writer.require().wiki.files.write(...args),
			remove: (...args) => writer.require().wiki.files.remove(...args),
		},
	};
}
