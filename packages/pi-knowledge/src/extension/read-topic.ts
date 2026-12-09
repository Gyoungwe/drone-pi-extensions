import { currentProject } from "../core/extension-helpers.js";
import type { KnowledgeRuntime } from "../core/knowledge-runtime.js";
import type * as Contract from "../read/contract.js";
import { createKnowledgeReadModel } from "../read/read-model.js";
import { createKnowledgeReviewModel } from "../read/reviews.js";
import { executeCategoryHostWrite } from "./category-tools.js";
import { answerTopic, CATEGORIES_TOPIC, READ_TOPIC, REVIEW_TOPIC, TIDY_TOPIC } from "./topic-request.js";

type Owner = Pick<
	KnowledgeRuntime,
	"config" | "services" | "wiki" | "tidy" | "writer" | "run" | "assertActive" | "attachSession" | "dispose"
>;
type Read = (input: never, project: string | null) => Promise<unknown>;

const projectOf = (cwd: string | null) => (cwd ? currentProject(cwd) : Promise.resolve(null));

function object(input: unknown): Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("input must be an object");
	return input as Record<string, unknown>;
}

/** The `pi-knowledge:read` queries; README "Events" is the contract. */
function readQueries(owner: Owner): Record<string, Read> {
	const reads = createKnowledgeReadModel(owner);
	const reviews = createKnowledgeReviewModel(owner);
	return {
		binding: async () => {
			const binding = await owner.config.readKnowledgeBinding({ fresh: true });
			return binding && { vaultId: binding.vaultId, revision: binding.revision, vault: binding.vault };
		},
		overview: (_input, project) => reads.overview(project),
		search: (input: Contract.KnowledgeSearchInput, project) => reads.search(input, project),
		readNote: (input: Contract.KnowledgeReadNoteInput, project) => reads.readNote(input, project),
		links: (input: Contract.KnowledgeLinksInput, project) => reads.links(input, project),
		graph: (input: Contract.KnowledgeGraphInput, project) => reads.graph(input, project),
		jobs: (input: Contract.KnowledgeJobsInput, project) => reads.jobs(input, project),
		recentByCategory: (input: Contract.KnowledgeRecentByCategoryInput, project) =>
			reads.recentByCategory(input, project),
		categories: (input: Contract.KnowledgeCategoriesInput, project) => reads.categories(input, project),
		reviews: (input: Contract.KnowledgeReviewsInput, project) => reviews.reviews(input, project),
		previewReview: (input: Contract.KnowledgePreviewReviewInput, project) =>
			reviews.previewReview(input, project),
		reviewHistory: (input: Contract.KnowledgeReviewHistoryInput, project) => reviews.history(input, project),
		tidyPlans: (input: { revision: number }, project) => owner.tidy.plans(input.revision, project),
		tidyFiles: (input: Parameters<Owner["tidy"]["files"]>[0], project) => owner.tidy.files(input, project),
		tidyHistory: (input: { revision: number }, project) => owner.tidy.history(input.revision, project),
	};
}

/** Host UI writes, run only after the user's explicit decision in the host. */
function hostWrites(owner: Owner): Record<string, Read> {
	const reviews = createKnowledgeReviewModel(owner);
	return {
		"review.apply": (input: Contract.KnowledgeApplyReviewInput, project) =>
			reviews.applyReview(input, project),
		"review.reject": (input: Contract.KnowledgeRejectReviewInput, project) =>
			reviews.rejectReview(input, project),
		"review.undo": (input: Contract.KnowledgeUndoReviewInput, project) => reviews.undoReview(input, project),
		"tidy.apply": (input: Parameters<Owner["tidy"]["apply"]>[0], project) => owner.tidy.apply(input, project),
		"tidy.moves": (input: Parameters<Owner["tidy"]["moves"]>[0], project) => owner.tidy.moves(input, project),
		"tidy.undo": (input: Parameters<Owner["tidy"]["undo"]>[0], project) => owner.tidy.undo(input, project),
		"tidy.modeBPlan": (input: Parameters<Owner["tidy"]["modeBPlan"]>[0], project) =>
			owner.tidy.modeBPlan(input, project),
		"tidy.modeBApply": (input: Parameters<Owner["tidy"]["modeBApply"]>[0], project) =>
			owner.tidy.modeBApply(input, project),
		"tidy.modeBUndo": (input: Parameters<Owner["tidy"]["modeBUndo"]>[0], project) =>
			owner.tidy.modeBUndo(input, project),
		"categories.create": (input: Record<string, unknown>, project) =>
			executeCategoryHostWrite(owner, "create", input, project),
		"categories.rename": (input: Record<string, unknown>, project) =>
			executeCategoryHostWrite(owner, "rename", input, project),
		"categories.merge": (input: Record<string, unknown>, project) =>
			executeCategoryHostWrite(owner, "merge", input, project),
		"categories.delete": (input: Record<string, unknown>, project) =>
			executeCategoryHostWrite(owner, "delete", input, project),
		"categories.promote": (input: Record<string, unknown>, project) =>
			executeCategoryHostWrite(owner, "promote", input, project),
	};
}

function dispatch(table: Record<string, Read>, label: string) {
	return async (name: string, input: unknown, cwd: string | null) => {
		const run = Object.hasOwn(table, name) ? table[name] : undefined;
		if (!run) throw new Error(`Unknown ${label}: ${name}`);
		return run(object(input) as never, await projectOf(cwd));
	};
}

/** The read-only entry answers `pi-knowledge:read`. */
export function registerReadTopic(events: Parameters<typeof answerTopic>[0], owner: Owner): () => void {
	return answerTopic(events, READ_TOPIC, dispatch(readQueries(owner), `${READ_TOPIC} query`), "query");
}

/** Executes `pi-knowledge:review` / `pi-knowledge:tidy` / `pi-knowledge:categories` for the full entry. */
export function createHostWrite(owner: Owner) {
	const run = dispatch(hostWrites(owner), "host write");
	return (topic: "review" | "tidy" | "categories", action: string, input: unknown, cwd: string | null) =>
		run(`${topic}.${action}`, input, cwd);
}

export { CATEGORIES_TOPIC, REVIEW_TOPIC, TIDY_TOPIC };
