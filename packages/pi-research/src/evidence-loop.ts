import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { FailureCandidateSink } from "./core/failure-candidates.js";
import { safeSegment } from "./evidence-loop-parse.js";
import { nodeSourceFiles } from "./evidence-node-files.js";
import { contained, currentReads, MAX_RESULTS, type SourceFiles } from "./evidence-sources.js";
import { createLoop, type Loop, type Pi, registerEvidenceTools, result } from "./evidence-tools.js";

export { citationUri, pageRange } from "./evidence-loop-parse.js";
export type { SourceFiles } from "./evidence-sources.js";

export interface EvidenceLoopOptions {
	failureCandidateSink?: FailureCandidateSink;
	/** Where sources are read from; the local disk unless the host supplies its own read access. */
	files?: SourceFiles;
}

function registerDepositTool(pi: Pi, loop: Loop) {
	pi.registerTool({
		name: "research_deposit_research_note",
		label: "Research · deposit sourced note",
		description:
			"Write a bounded, source-linked research note under the workspace. This records a candidate synthesis and never claims scientific verification.",
		drone: { capabilities: ["research"] },
		parameters: {
			type: "object",
			properties: {
				title: { type: "string", minLength: 1 },
				markdown: { type: "string", minLength: 1, maxLength: 30_000 },
				source_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_RESULTS },
				slug: { type: "string" },
			},
			required: ["title", "markdown", "source_ids"],
		},
		async execute(id, params, _signal, _update, ctx) {
			const state = loop.stateFor(ctx);
			const ids = Array.from(
				new Set<string>((Array.isArray(params?.source_ids) ? params.source_ids : []).map(String)),
			);
			if (!ids.length) throw new Error("source_ids must contain at least one source read this session");
			const sources = await currentReads(loop.files, state, ids, () =>
				loop.report("source-changed-mid-read", id),
			);
			if (sources.length !== ids.length) throw new Error("every source_id must have a current read receipt");
			const cwd = resolve(String(ctx?.cwd || process.cwd()));
			const notesRoot = join(cwd, ".pi", "research-notes");
			const slug = safeSegment(params?.slug || String(params.title).slice(0, 48).replace(/\s+/g, "-"));
			const path = join(notesRoot, `${slug}.md`);
			if (!contained(cwd, path)) throw new Error("note path escapes workspace");
			const citationLines = sources.map(
				(source) => `- [${source.title}](${source.uri}) (sha256: ${source.hash})`,
			);
			const note = `# ${String(params.title).trim()}\n\n${String(params.markdown).trim()}\n\n## Sources\n${citationLines.join("\n")}\n\n> Candidate synthesis only; scientific verification remains false.\n`;
			await mkdir(dirname(path), { recursive: true });
			const temporary = `${path}.${process.pid}.tmp`;
			await writeFile(temporary, note, "utf8");
			await rename(temporary, path);
			state.deposits += 1;
			return result({
				path: relative(cwd, path).split(sep).join("/"),
				status: "written",
				source_ids: ids,
				scientificallyVerified: false,
			});
		},
	});
}

export function registerEvidenceLoop(pi: Pi, options: EvidenceLoopOptions = {}): void {
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	const loop = createLoop({ ...options, files: options.files ?? nodeSourceFiles });
	registerEvidenceTools(pi, loop, () => registerDepositTool(pi, loop));
}
