import { type SourceFiles } from "./evidence-sources.js";
import type { Pi } from "./evidence-tools.js";
export { citationUri, pageRange } from "./evidence-loop-parse.js";
export type { SourceFiles } from "./evidence-sources.js";
/** The full entry's only evidence tool: it writes a note under the workspace. */
export declare function registerDepositTool(pi: Pi, files?: SourceFiles): void;
