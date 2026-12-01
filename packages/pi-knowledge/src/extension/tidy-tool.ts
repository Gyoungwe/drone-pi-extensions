import { knowledgeDirectory } from "../core/config.js";
import { result } from "../core/extension-helpers.js";
import { TIDY_CATEGORIES, type TidyCategory, type TidyPlan } from "../core/kb-tidy-catalog.js";
import { createTidyStore } from "../core/kb-tidy-store.js";
import { createLocalWikiReviewPorts } from "../core/wiki-review-node.js";

export const TIDY_TOOL = "knowledge_tidy_plan";

export interface TidyToolInput {
	categories?: TidyCategory[];
}

/**
 * Registers the tidy plan tool. With `staging` it stores the plan in this plugin's private state
 * (never in the Vault) and returns its ID; without it (the read-only knowledge bot) it only returns
 * the summary. No model tool applies, moves or undoes anything: that is the runtime API's job after
 * the user confirms in the knowledge panel.
 */
export function registerTidyTool(
	pi: { registerTool(tool: object): void },
	staging: boolean,
	run: (input: TidyToolInput, context: unknown) => Promise<object>,
): void {
	pi.registerTool({
		name: TIDY_TOOL,
		label: "Knowledge · tidy plan",
		drone: staging ? { capabilities: ["knowledge"] } : { readOnly: true, capabilities: ["knowledge"] },
		description: [
			"Plan a tidy of the bound knowledge Vault from the health-check inventory: Obsidian frontmatter fields,",
			"encoding, link syntax, Logseq property blocks, optional formatting, and a move list for the host's batch move.",
			staging
				? "Stages the plan in plugin-private state and returns its ID and per-category file counts; it never changes the Vault."
				: "Read-only: returns the summary only and stages nothing.",
			"The user reviews diffs and applies batches in the knowledge panel; this tool cannot apply anything.",
		].join(" "),
		parameters: {
			type: "object",
			properties: {
				categories: { type: "array", items: { type: "string", enum: [...TIDY_CATEGORIES] }, minItems: 1 },
			},
			additionalProperties: false,
		},
		async execute(
			_id: string,
			input: TidyToolInput,
			_signal: AbortSignal,
			_update: unknown,
			context: unknown,
		) {
			return result(await run(input ?? {}, context));
		},
	});
}

/** The CLI adapter stages into the same store, rooted in the local application knowledge directory. */
export async function stageLocalTidyPlan(vaultId: string, plan: object) {
	const store = createTidyStore(createLocalWikiReviewPorts({ knowledgeDirectory }).state, vaultId);
	const staged = await store.stage(plan as TidyPlan, Date.now());
	return { ...staged.summary, staged: true, alreadyStaged: staged.alreadyStaged };
}
