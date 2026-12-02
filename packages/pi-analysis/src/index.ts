import { AssemblyAdapter } from "./assembly.js";
import { BulkRnaseqAdapter } from "./bulk-rnaseq.js";
import { AnalysisAdapterRegistry } from "./registry.js";

// Library entry (package "." export). It registers no Pi tools: every tool is read-only and
// lives in the extension entry `index.readonly.ts` (docs/PI-EXTENSION-CONVENTIONS.md §5).
export * from "./analysis-contract.js";
export * from "./assembly.js";
export { BulkRnaseqNumericalComparator } from "./bulk-comparator.js";
export { DESEQ2_NUMERICAL_POLICY } from "./bulk-numerical-policy.js";
export { DESEQ2_RESULT_POLICY } from "./bulk-results.js";
export * from "./bulk-rnaseq.js";
export type {
	BulkReference,
	BulkSample,
	BulkScientificPlan,
	BulkScientificPlanContent,
} from "./bulk-scientific-plan.js";
export {
	normalizeBulkScientificPlan,
	readBulkScientificPlan,
	scientificPlanHash,
} from "./bulk-scientific-plan.js";
export * from "./evidence-plan.js";
export * from "./registry.js";

/** The versioned registry of every bundled adapter. */
export function createAnalysisAdapterRegistry(): AnalysisAdapterRegistry {
	return new AnalysisAdapterRegistry([new BulkRnaseqAdapter(), new AssemblyAdapter()]);
}
