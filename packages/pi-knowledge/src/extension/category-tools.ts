import type { CategoryMutationAction, CategoryMutationInput } from "../core/category-registry-write.js";
import { result } from "../core/extension-helpers.js";
import type { KnowledgeRuntime } from "../core/knowledge-runtime.js";
import { KNOWLEDGE_CATEGORY_DESCRIPTORS } from "../core/note-category.js";
import { unconfiguredHint } from "../core/settings.js";
import type { KnowledgeCategoriesResult, KnowledgeCategoryView } from "../read/contract.js";
import type { WriterSlot } from "./write-ports.js";

export const CATEGORY_MANAGE_TOOL = "knowledge_manage_categories";

export const CATEGORY_MANAGE_SPEC = {
	name: CATEGORY_MANAGE_TOOL,
	label: "Knowledge · manage categories",
	description: [
		"Inspect or manage Vault knowledge categories (10 built-in seeds + Vault-local custom categories).",
		"Always list first and reuse an existing category or alias before creating a new one.",
		"Collisions, stopwords, and near-duplicates are rejected; merge defaults to alias forwarding without rewriting notes.（管理知识库笔记分类）",
	].join(" "),
	parameters: {
		type: "object",
		properties: {
			action: { type: "string", enum: ["list", "create", "rename", "merge", "promote"] },
			id: { type: "string" },
			label: { type: "string" },
			aliases: { type: "array", items: { type: "string" }, maxItems: 24 },
			folder: { type: "string" },
			source_id: { type: "string" },
			target_id: { type: "string" },
			rewrite_notes: { type: "boolean" },
			expected_revision: { type: "integer", minimum: 0 },
			rationale: { type: "string", maxLength: 600 },
		},
		required: ["action"],
		additionalProperties: false,
	},
};

const BUILTIN_LABEL = new Map<string, string>(
	KNOWLEDGE_CATEGORY_DESCRIPTORS.map((desc) => [desc.id, desc.labelEn]),
);

export interface StatusCategorySummary {
	id: string;
	label: string;
	aliases: string[];
	count: number;
}

/** Compact category summary attached to `knowledge_status` so AI checks existing IDs first. */
export function summarizeCategoriesForStatus(
	view: { categories?: KnowledgeCategoryView[]; discovered?: KnowledgeCategoryView[] } | null | undefined,
): StatusCategorySummary[] {
	if (!view) return [];
	const toSummary = (entry: KnowledgeCategoryView): StatusCategorySummary => ({
		id: entry.id,
		label: entry.label || BUILTIN_LABEL.get(entry.id) || entry.id,
		aliases: entry.aliases,
		count: entry.count,
	});
	return [...(view.categories ?? []).map(toSummary), ...(view.discovered ?? []).slice(0, 12).map(toSummary)];
}

export interface CategoryHostWriteInput {
	revision?: number;
	expectedRevision?: number;
	id?: string;
	label?: string;
	aliases?: string[];
	folder?: string;
	pinned?: boolean;
	sourceId?: string;
	targetId?: string;
	rewriteNotes?: boolean;
}

type CategoryWriteOwner = Pick<KnowledgeRuntime, "config" | "services" | "writer" | "run">;

function parseStringArray(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error("aliases must be an array of strings");
	return value.map((item) => String(item ?? ""));
}

async function syncRewrittenNotes(
	service: { request(op: string, input?: object): Promise<unknown> },
	rewrittenPaths: readonly string[] | undefined,
): Promise<void> {
	if (!rewrittenPaths?.length) return;
	for (let i = 0; i < rewrittenPaths.length; i += 100)
		await service.request("changed", { paths: rewrittenPaths.slice(i, i + 100) });
}

/** Executes `pi-knowledge:categories` write actions for host UIs through the attached writer. */
export async function executeCategoryHostWrite(
	owner: CategoryWriteOwner,
	action: CategoryMutationAction,
	raw: Record<string, unknown>,
	project: string | null,
): Promise<KnowledgeCategoriesResult & { rewritten?: number; skipped?: number }> {
	return owner.run(async () => {
		const input = raw as CategoryHostWriteInput;
		const binding = await owner.config.readKnowledgeBinding({ fresh: true });
		if (!binding) throw new Error("No application knowledge Vault is bound");
		if (input.revision !== undefined && input.revision !== binding.revision)
			throw new Error("Knowledge binding changed; refresh before editing categories");
		if (typeof input.expectedRevision !== "number" || !Number.isInteger(input.expectedRevision))
			throw new Error("expectedRevision is required");
		const mutation: CategoryMutationInput = {
			action,
			expectedRevision: input.expectedRevision,
			id: typeof input.id === "string" ? input.id : undefined,
			label: typeof input.label === "string" ? input.label : undefined,
			aliases: parseStringArray(input.aliases),
			folder: typeof input.folder === "string" ? input.folder : undefined,
			pinned: typeof input.pinned === "boolean" ? input.pinned : undefined,
			sourceId: typeof input.sourceId === "string" ? input.sourceId : undefined,
			targetId: typeof input.targetId === "string" ? input.targetId : undefined,
			rewriteNotes: input.rewriteNotes === true,
			createdBy: "user",
		};
		const mutated = await owner.writer.require().mutateCategories(binding.vault, mutation);
		const service = await owner.services.getKnowledgeService(binding);
		await syncRewrittenNotes(service, mutated.rewrittenPaths);
		await service.request("reconcile");
		const latest = (await service.request("categories", { project })) as Omit<
			KnowledgeCategoriesResult,
			"bindingRevision" | "project"
		>;
		return owner.config.withKnowledgeBinding(binding, () => ({
			...latest,
			bindingRevision: binding.revision,
			project,
			...(mutated.rewritten !== undefined
				? { rewritten: mutated.rewritten, skipped: mutated.skipped ?? 0 }
				: {}),
		}));
	});
}

interface LocalCategoryService {
	binding: { vault: string; vaultId: string; revision: number };
	project: string | null;
	service: { request(op: string, input?: object): Promise<unknown> };
}

/** Pure Pi tool `knowledge_manage_categories` (registered on full entry only). */
export function createCategoryManageTool(
	resolveLocal: (ctx: unknown) => Promise<LocalCategoryService | null>,
	writer: WriterSlot,
) {
	return {
		...CATEGORY_MANAGE_SPEC,
		async execute(
			_id: string,
			params: Record<string, unknown>,
			_signal: unknown,
			_update: unknown,
			ctx: unknown,
		) {
			const local = await resolveLocal(ctx);
			if (!local) return result({ status: "unconfigured", hint: unconfiguredHint() });
			const action = String(params?.action ?? "");
			await local.service.request("reconcile");
			const current = (await local.service.request("categories", {
				project: local.project,
			})) as Omit<KnowledgeCategoriesResult, "bindingRevision" | "project">;
			if (action === "list")
				return result({
					status: "ok",
					registryRevision: current.registryRevision,
					categories: current.categories,
					discovered: current.discovered,
					counts: current.counts,
					...(current.warnings?.length ? { warnings: current.warnings } : {}),
				});
			if (action !== "create" && action !== "rename" && action !== "merge" && action !== "promote")
				throw new Error(`Unsupported category action: ${action}`);
			const expectedRevision =
				typeof params?.expected_revision === "number" ? params.expected_revision : current.registryRevision;
			const mutation: CategoryMutationInput = {
				action,
				expectedRevision,
				id: typeof params?.id === "string" ? params.id : undefined,
				label: typeof params?.label === "string" ? params.label : undefined,
				aliases: parseStringArray(params?.aliases),
				folder: typeof params?.folder === "string" ? params.folder : undefined,
				sourceId: typeof params?.source_id === "string" ? params.source_id : undefined,
				targetId: typeof params?.target_id === "string" ? params.target_id : undefined,
				rewriteNotes: params?.rewrite_notes === true,
				createdBy: "ai",
			};
			const mutated = await writer.require().mutateCategories(local.binding.vault, mutation);
			await syncRewrittenNotes(local.service, mutated.rewrittenPaths);
			if (mutated.rewrittenPaths?.length) await local.service.request("reconcile");
			const latest = (await local.service.request("categories", {
				project: local.project,
			})) as Omit<KnowledgeCategoriesResult, "bindingRevision" | "project">;
			return result({
				status: "updated",
				action,
				registryRevision: latest.registryRevision,
				categories: latest.categories,
				discovered: latest.discovered,
				counts: latest.counts,
				...(mutated.rewritten !== undefined
					? { rewritten: mutated.rewritten, skipped: mutated.skipped ?? 0 }
					: {}),
			});
		},
	};
}
