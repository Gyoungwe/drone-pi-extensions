import type { PluginRuntimeCapabilities } from "@gyoungwe/plugin-api/runtime";
import type { KnowledgeBinding } from "../core/config.js";
import { createTidyApplier, type TidyApplyInput } from "../core/kb-tidy-apply.js";
import type { TidyCategory, TidyPlan, TidyPlanSummary } from "../core/kb-tidy-catalog.js";
import { createTidyHistory, tidyHistory } from "../core/kb-tidy-history.js";
import { createTidyStore, type TidyStore } from "../core/kb-tidy-store.js";
import { createBrokerKnowledgeState } from "./native-state.js";
import type { KnowledgeReadOwner } from "./read-model.js";
import { createBrokerTidyVault } from "./tidy-ports.js";

interface Bound {
	binding: KnowledgeBinding;
	store: TidyStore;
}

/** What the bot's read-only plan says instead of a plan ID: staging is the primary session's or the UI's job. */
export const UNSTAGED_NEXT =
	"Read-only preview: nothing was staged. The primary session (knowledge_tidy_plan) or the knowledge panel (runtime operation tidyPlan) regenerates the same plan ID from the same Vault and categories and stages it.";

/**
 * The tidy runtime API the knowledge panel and the host call. Generating and staging a plan writes
 * plugin-private state only; applying, moving and undoing are host operations that run only after
 * an explicit user confirmation, never model tools.
 */
export function createKnowledgeTidy(
	owner: KnowledgeReadOwner,
	capabilities: PluginRuntimeCapabilities,
	stateRoot: string,
) {
	const state = createBrokerKnowledgeState(capabilities, stateRoot);
	let tail: Promise<unknown> = Promise.resolve();
	/** One tidy write at a time per runtime, so two batches never interleave on the same plan. */
	function exclusive<T>(work: () => Promise<T>): Promise<T> {
		const next = tail.then(work, work);
		// The caller still receives `next` and its rejection; only the queue moves on.
		tail = next.catch(() => undefined);
		return next;
	}
	async function bound<T>(revision: number | undefined, work: (context: Bound) => Promise<T>): Promise<T> {
		return owner.run(async () => {
			const binding = await owner.config.readKnowledgeBinding({ fresh: true });
			if (!binding) throw new Error("No application knowledge Vault is bound");
			if (revision !== undefined && binding.revision !== revision)
				throw new Error("Knowledge binding changed; refresh before tidying");
			const store = createTidyStore(state, binding.vaultId);
			return owner.config.withKnowledgeBinding(binding, () => work({ binding, store }));
		});
	}
	const vault = (binding: KnowledgeBinding, moves = false) =>
		createBrokerTidyVault(capabilities, binding.vault, moves);

	/** Computes the plan from the index's own Vault inventory; `stage: false` is the bot's read-only preview. */
	async function plan(
		input: { revision?: number; categories?: TidyCategory[] },
		project: string | null,
		stage: boolean,
	) {
		return bound(input.revision, async ({ binding, store }) => {
			const service = await owner.services.getKnowledgeService(binding);
			await service.request("reconcile");
			const args = { project, categories: input.categories, summaryOnly: !stage };
			const result = (await service.request("tidyPlan", args)) as TidyPlan | TidyPlanSummary;
			if (!stage) return { ...result, staged: false, next: UNSTAGED_NEXT };
			const staged = await exclusive(() => store.stage(result as TidyPlan, Date.now()));
			return { ...staged.summary, staged: true, alreadyStaged: staged.alreadyStaged };
		});
	}

	return {
		plan,
		plans: (revision: number, project: string | null) => bound(revision, ({ store }) => store.plans(project)),
		files: (
			input: { revision: number; planId: string; category?: TidyCategory; offset?: number; limit?: number },
			project: string | null,
		) =>
			bound(input.revision, ({ store }) =>
				store.files(input.planId, project, {
					...(input.category ? { category: input.category } : {}),
					offset: input.offset ?? 0,
					limit: input.limit ?? 20,
				}),
			),
		apply: (input: TidyApplyInput & { revision: number }, project: string | null) =>
			bound(input.revision, async ({ binding, store }) =>
				exclusive(async () => createTidyApplier(store, await vault(binding)).apply(input, project)),
			),
		moves: (input: { revision: number; planId: string }, project: string | null) =>
			bound(input.revision, async ({ binding, store }) =>
				exclusive(async () =>
					createTidyApplier(store, await vault(binding, true)).moves(input.planId, project),
				),
			),
		history: (revision: number, project: string | null) =>
			bound(revision, ({ store }) => tidyHistory(store, project)),
		undo: (input: { revision: number; batchId: string; path?: string }, project: string | null) =>
			bound(input.revision, async ({ binding, store }) =>
				exclusive(async () =>
					createTidyHistory(store, await vault(binding, true)).undo(input.batchId, project, input.path),
				),
			),
	};
}
export type KnowledgeTidy = ReturnType<typeof createKnowledgeTidy>;
