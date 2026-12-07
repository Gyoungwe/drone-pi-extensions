import { isAbsolute, relative, resolve } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import type { KnowledgeBinding } from "../core/config.js";
import { createTidyApplier, type TidyApplyInput, type TidyVaultPorts } from "../core/kb-tidy-apply.js";
import type { TidyCategory, TidyPlan, TidyPlanSummary } from "../core/kb-tidy-catalog.js";
import type { AiClassifySuggestion } from "../core/kb-tidy-classify.js";
import { createTidyHistory, tidyHistory } from "../core/kb-tidy-history.js";
import {
	applyAiSuggestionsToPlan,
	type ModeBMigrationPlan,
	type ModeBPlanOptions,
	planModeBMigration,
} from "../core/kb-tidy-mode-b.js";
import type { applyModeBMigration, rollbackModeBMigration } from "../core/kb-tidy-mode-b-apply.js";
import { createTidyStore, type TidyStore } from "../core/kb-tidy-store.js";
import type { WikiReviewPorts } from "../core/wiki-review-ports.js";
import type { KnowledgeReadOwner } from "../read/read-model.js";

export interface ModeBPlanInput extends ModeBPlanOptions {
	revision?: number;
	aiSuggestions?: readonly AiClassifySuggestion[];
}

export interface ModeBApplyInput {
	revision?: number;
	plan?: ModeBMigrationPlan;
	planId?: string;
	sourceVaultRoot?: string;
	targetVaultRoot?: string;
	subDirs?: readonly string[];
	slugOverrides?: Readonly<Record<string, string>>;
	aiSuggestions?: readonly AiClassifySuggestion[];
	maxNonMdPerDir?: number;
	maxTableBytes?: number;
	maxPdfBytes?: number;
}

export interface ModeBUndoInput {
	batchId: string;
	targetVaultRoot?: string;
	revision?: number;
}

function assertAbsolutePath(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim() === "" || !isAbsolute(value)) {
		throw new Error(`${field} must be a non-empty absolute path`);
	}
	return resolve(value);
}

/** Validates Mode B source & target vault roots: both non-empty absolute paths, disjoint and non-nested. */
export function validateModeBPaths(
	sourceVaultRoot: unknown,
	targetVaultRoot: unknown,
): {
	source: string;
	target: string;
} {
	const source = assertAbsolutePath(sourceVaultRoot, "sourceVaultRoot");
	const target = assertAbsolutePath(targetVaultRoot, "targetVaultRoot");
	const relTarget = relative(source, target);
	const relSource = relative(target, source);
	const targetInsideSource = relTarget === "" || (!relTarget.startsWith("..") && relTarget !== "..");
	const sourceInsideTarget = relSource === "" || (!relSource.startsWith("..") && relSource !== "..");
	if (source === target || targetInsideSource || sourceInsideTarget) {
		throw new Error(
			"Mode B targetVaultRoot must be distinct from and outside sourceVaultRoot (source is strictly read-only)",
		);
	}
	return { source, target };
}

function modeBStoreIdForTarget(targetVaultRoot: string): string {
	return `mode-b-${sha256Hex(resolve(targetVaultRoot)).slice(0, 24)}`;
}

interface Bound {
	binding: KnowledgeBinding;
	store: TidyStore;
}

/** What a read-only plan says instead of a plan ID: staging is the full entry's job. */
export const UNSTAGED_NEXT =
	"Read-only preview: nothing was staged. knowledge_tidy_plan (or the host's pi-knowledge:tidy request) regenerates the same plan ID from the same Vault and categories and stages it.";

/** The Vault as tidy writes it; `withMoves` asks for batch moves, which a port may not offer. */
export type TidyVaultFactory = (binding: KnowledgeBinding, withMoves: boolean) => Promise<TidyVaultPorts>;

async function resolveModeBStore(
	owner: KnowledgeReadOwner,
	state: WikiReviewPorts["state"],
	targetVaultRoot: string,
	revision?: number,
): Promise<TidyStore> {
	const binding = await owner.config.readKnowledgeBinding({ fresh: true });
	if (binding) {
		if (revision !== undefined && binding.revision !== revision)
			throw new Error("Knowledge binding changed; refresh before tidying");
		return createTidyStore(state, binding.vaultId);
	}
	return createTidyStore(state, modeBStoreIdForTarget(targetVaultRoot));
}

async function resolveModeBPlanForApply(
	owner: KnowledgeReadOwner,
	state: WikiReviewPorts["state"],
	input: ModeBApplyInput,
): Promise<ModeBMigrationPlan> {
	if (input.plan) {
		const { source, target } = validateModeBPaths(input.plan.sourceVaultRoot, input.plan.targetVaultRoot);
		return { ...input.plan, sourceVaultRoot: source, targetVaultRoot: target };
	}
	if (input.planId) {
		const target = input.targetVaultRoot
			? assertAbsolutePath(input.targetVaultRoot, "targetVaultRoot")
			: null;
		const binding = await owner.config.readKnowledgeBinding({ fresh: true });
		const candidates = [
			...(binding ? [createTidyStore(state, binding.vaultId)] : []),
			...(target ? [createTidyStore(state, modeBStoreIdForTarget(target))] : []),
		];
		for (const candidate of candidates) {
			const found = await candidate.read<ModeBMigrationPlan>(`mode-b-plans/${input.planId}`);
			if (found) {
				const { source, target: dst } = validateModeBPaths(found.sourceVaultRoot, found.targetVaultRoot);
				return { ...found, sourceVaultRoot: source, targetVaultRoot: dst };
			}
		}
		throw new Error(`Unknown Mode B migration plan: ${input.planId}`);
	}
	const { source, target } = validateModeBPaths(input.sourceVaultRoot, input.targetVaultRoot);
	const planned = await planModeBMigration({ ...input, sourceVaultRoot: source, targetVaultRoot: target });
	return input.aiSuggestions && input.aiSuggestions.length > 0
		? applyAiSuggestionsToPlan(planned, input.aiSuggestions)
		: planned;
}

/** Write-capable Mode B executor ports injected by the full entry only (keeps read-only bundle write-free). */
export interface TidyModeBPorts {
	apply: typeof applyModeBMigration;
	undo: typeof rollbackModeBMigration;
}

function createModeBActions(
	owner: KnowledgeReadOwner,
	state: WikiReviewPorts["state"],
	exclusive: <T>(work: () => Promise<T>) => Promise<T>,
	modeBPorts?: TidyModeBPorts,
) {
	const requirePorts = () => {
		if (!modeBPorts) throw new Error("Mode B write operations require the full pi-knowledge writer");
		return modeBPorts;
	};
	return {
		modeBPlan: (input: ModeBPlanInput, _project: string | null) =>
			owner.run(async () => {
				const { source, target } = validateModeBPaths(input.sourceVaultRoot, input.targetVaultRoot);
				let planned = await planModeBMigration({
					...input,
					sourceVaultRoot: source,
					targetVaultRoot: target,
				});
				if (input.aiSuggestions && input.aiSuggestions.length > 0)
					planned = applyAiSuggestionsToPlan(planned, input.aiSuggestions);
				const store = await resolveModeBStore(owner, state, target, input.revision);
				await store.write(`mode-b-plans/${planned.planId}`, planned);
				return planned;
			}),
		modeBApply: (input: ModeBApplyInput, project: string | null) =>
			owner.run(() =>
				exclusive(async () => {
					const plan = await resolveModeBPlanForApply(owner, state, input);
					const store = await resolveModeBStore(owner, state, plan.targetVaultRoot, input.revision);
					return requirePorts().apply(plan, { store, project });
				}),
			),
		modeBUndo: (input: ModeBUndoInput, _project: string | null) =>
			owner.run(() =>
				exclusive(async () => {
					if (typeof input.batchId !== "string" || input.batchId.trim() === "")
						throw new Error("batchId must be a non-empty string");
					const binding = await owner.config.readKnowledgeBinding({ fresh: true });
					if (binding && input.revision !== undefined && binding.revision !== input.revision)
						throw new Error("Knowledge binding changed; refresh before tidying");
					const stores: TidyStore[] = [];
					if (binding) stores.push(createTidyStore(state, binding.vaultId));
					if (input.targetVaultRoot) {
						const target = assertAbsolutePath(input.targetVaultRoot, "targetVaultRoot");
						stores.push(createTidyStore(state, modeBStoreIdForTarget(target)));
					}
					if (stores.length === 0)
						throw new Error("No bound Vault or targetVaultRoot provided to locate Mode B batch");
					for (const store of stores) {
						if (await store.read(`mode-b/${input.batchId}`)) return requirePorts().undo(input.batchId, store);
					}
					throw new Error(`Unknown Mode B migration batch: ${input.batchId}`);
				}),
			),
	};
}

/**
 * The tidy API the host UI calls. Generating and staging a plan writes package-private state only;
 * applying, moving and undoing run only after an explicit user confirmation, never as model tools.
 */
export function createKnowledgeTidy(
	owner: KnowledgeReadOwner,
	state: WikiReviewPorts["state"],
	vaultPorts: TidyVaultFactory,
	modeBPorts?: TidyModeBPorts,
) {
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
	const vault = (binding: KnowledgeBinding, moves = false) => vaultPorts(binding, moves);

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
		...createModeBActions(owner, state, exclusive, modeBPorts),
	};
}
export type KnowledgeTidy = ReturnType<typeof createKnowledgeTidy>;
