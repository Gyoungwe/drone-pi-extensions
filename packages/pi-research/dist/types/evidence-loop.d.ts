import type { FailureCandidateSink } from "./core/failure-candidates.js";
import { type SourceFiles } from "./evidence-sources.js";
import { type Pi } from "./evidence-tools.js";
export { citationUri, pageRange } from "./evidence-loop-parse.js";
export type { SourceFiles } from "./evidence-sources.js";
export interface EvidenceLoopOptions {
    failureCandidateSink?: FailureCandidateSink;
    /** Where sources are read from; the local disk unless the host supplies its own read access. */
    files?: SourceFiles;
}
export declare function registerEvidenceLoop(pi: Pi, options?: EvidenceLoopOptions): void;
