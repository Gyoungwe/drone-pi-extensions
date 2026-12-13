import { result } from "../core/extension-helpers.js";
import type { TidyCategory } from "../core/kb-tidy-catalog.js";

import { KNOWLEDGE_MAINTAIN_SPEC } from "./write-tool-specs.js";

export { TIDY_TOOL } from "./write-tool-specs.js";

export interface TidyToolInput {
	categories?: TidyCategory[];
}

/**
 * The tidy plan tool. It stages the plan in this package's private state (never in the Vault) and
 * returns its ID; nothing here applies, moves or undoes anything: the host's pi-knowledge:tidy
 * request does that after the user confirms.
 */
export function tidyPlanTool(run: (input: TidyToolInput, context: unknown) => Promise<object>) {
	return {
		...KNOWLEDGE_MAINTAIN_SPEC,
		async execute(
			_id: string,
			input: TidyToolInput,
			_signal: AbortSignal,
			_update: unknown,
			context: unknown,
		) {
			return result(await run(input ?? {}, context));
		},
	};
}
