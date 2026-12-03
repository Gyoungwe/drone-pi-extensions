import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { type BranchRead, branchReads } from "./evidence-branch.js";
import { safeSegment } from "./evidence-loop-parse.js";
import { nodeSourceFiles } from "./evidence-node-files.js";
import { contained, MAX_RESULTS, readSource, type SourceFiles } from "./evidence-sources.js";
import type { Pi } from "./evidence-tools.js";
import type { Context } from "./research-loop-tool.js";
import { versionedResult, WRITES_WORKSPACE } from "./tool-meta.js";

export { citationUri, pageRange } from "./evidence-loop-parse.js";
export type { SourceFiles } from "./evidence-sources.js";

/** Each source as read this branch, after re-reading it to check that it is unchanged. */
async function currentBranchReads(files: SourceFiles, ctx: Context, cwd: string, ids: readonly string[]) {
	const reads = branchReads(ctx);
	const current: BranchRead[] = [];
	for (const id of ids) {
		const read = reads.get(id);
		if (!read) throw new Error("every source_id must have a current read receipt");
		const root = resolve(cwd, read.source_root);
		const path = resolve(cwd, read.file);
		if (!contained(cwd, root) || !contained(root, path)) throw new Error("read receipt escapes workspace");
		const source = await readSource(files, root, path);
		if (source?.id !== id || source.hash !== read.hash)
			throw new Error("Source changed since reading; search and read its current version");
		current.push(read);
	}
	return current;
}

function noteText(title: string, markdown: string, sources: readonly BranchRead[]) {
	const citationLines = sources.map(
		(source) => `- [${source.title}](${source.uri}) (sha256: ${source.hash})`,
	);
	return `# ${title.trim()}\n\n${markdown.trim()}\n\n## Sources\n${citationLines.join("\n")}\n\n> Candidate synthesis only; scientific verification remains false.\n`;
}

/** The full entry's only evidence tool: it writes a note under the workspace. */
export function registerDepositTool(pi: Pi, files: SourceFiles = nodeSourceFiles): void {
	pi.registerTool({
		name: "research_deposit_research_note",
		label: "Research · deposit sourced note",
		description:
			"Write a bounded, source-linked research note under the workspace. Every source_id must have been read with research_read_source in this session. This records a candidate synthesis and never claims scientific verification.",
		...WRITES_WORKSPACE,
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
		async execute(_id, params, _signal, _update, ctx) {
			const ids = [
				...new Set<string>((Array.isArray(params?.source_ids) ? params.source_ids : []).map(String)),
			];
			if (!ids.length) throw new Error("source_ids must contain at least one source read this session");
			const cwd = resolve(String(ctx?.cwd || process.cwd()));
			const sources = await currentBranchReads(files, ctx, cwd, ids);
			const slug = safeSegment(params?.slug || String(params.title).slice(0, 48).replace(/\s+/g, "-"));
			const path = join(cwd, ".pi", "research-notes", `${slug}.md`);
			if (!contained(cwd, path)) throw new Error("note path escapes workspace");
			await mkdir(dirname(path), { recursive: true });
			const temporary = `${path}.${process.pid}.tmp`;
			await writeFile(temporary, noteText(String(params.title), String(params.markdown), sources), "utf8");
			await rename(temporary, path);
			return versionedResult({
				path: relative(cwd, path).split(sep).join("/"),
				status: "written",
				source_ids: ids,
				scientificallyVerified: false,
			});
		},
	});
}
