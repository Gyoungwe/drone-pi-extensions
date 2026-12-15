import { createHash } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import {
	assertNoSymlinkEscape,
	canonicalizePath,
	canonicalWorkspaceId,
} from "@gyoungwe/node-runtime/path-safety";
import { type BranchRead, branchReads } from "./evidence-branch.js";
import { safeSegment } from "./evidence-loop-parse.js";
import { nodeSourceFiles } from "./evidence-node-files.js";
import {
	assertAllowedSourcePath,
	contained,
	MAX_RESULTS,
	readSource,
	type SourceFiles,
} from "./evidence-sources.js";
import type { Pi } from "./evidence-tools.js";
import { safeRealpathSync } from "./extra-source-dirs.js";
import type { Context } from "./research-loop-tool.js";
import { versionedResult, WRITES_WORKSPACE } from "./tool-meta.js";

export { citationUri, pageRange } from "./evidence-loop-parse.js";
export type { SourceFiles } from "./evidence-sources.js";

/** Each source as read this branch, after re-reading it to check that it is unchanged. */
async function currentBranchReads(
	files: SourceFiles,
	ctx: Context,
	cwd: string,
	ids: readonly string[],
	extraDirs: readonly string[],
) {
	const reads = branchReads(ctx);
	const current: BranchRead[] = [];
	for (const id of ids) {
		const read = reads.get(id);
		if (!read) throw new Error("every source_id must have a current read receipt");
		const root = resolve(cwd, read.source_root);
		const path = resolve(cwd, read.file);
		const { realRoot, realPath } = await assertAllowedSourcePath(files, cwd, root, path, () => extraDirs);
		const source = await readSource(files, realRoot, realPath);
		if (source?.id !== id || source.hash !== read.hash)
			throw new Error("Source changed since reading; search and read its current version");
		current.push(read);
	}
	return current;
}

function isWithinReadOnlyDir(dir: string, targetPath: string): boolean {
	if (contained(dir, targetPath)) return true;
	const normDir = canonicalWorkspaceId(safeRealpathSync(dir)).replace(/\/+$/u, "");
	const normTarget = canonicalWorkspaceId(resolve(targetPath)).replace(/\/+$/u, "");
	return normTarget === normDir || normTarget.startsWith(`${normDir}/`);
}

function noteText(title: string, markdown: string, sources: readonly BranchRead[]) {
	const citationLines = sources.map(
		(source) => `- [${source.title}](${source.uri}) (sha256: ${source.hash})`,
	);
	return `# ${title.trim()}\n\n${markdown.trim()}\n\n## Sources\n${citationLines.join("\n")}\n\n> Candidate synthesis only; scientific verification remains false.\n`;
}

/** The full entry's only evidence tool: it writes a note under the workspace (never into extraSourceDirs). */
export function registerDepositTool(
	pi: Pi,
	files: SourceFiles = nodeSourceFiles,
	extraSourceDirs: () => readonly string[] = () => [],
): void {
	pi.registerTool({
		name: "research_deposit_research_note",
		label: "Research · deposit sourced note",
		description:
			"Write a bounded, source-linked research note under the workspace. Every source_id must have been read with research_read_source in this session. This records a candidate synthesis and never claims scientific verification.（保存带来源引用的研究笔记）",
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
			const cwd = safeRealpathSync(String(ctx?.cwd || process.cwd()));
			const extraDirs = extraSourceDirs();
			const sources = await currentBranchReads(files, ctx, cwd, ids, extraDirs);
			const slug = safeSegment(params?.slug || String(params.title).slice(0, 48).replaceAll(/\s+/g, "-"));
			const path = join(cwd, ".pi", "research-notes", `${slug}.md`);
			if (!contained(cwd, path)) throw new Error("note path escapes workspace");
			await assertNoSymlinkEscape(path, cwd, "note path", "workspace");
			const canonicalNotePath = await canonicalizePath(path);
			if (
				extraDirs.some((dir) => isWithinReadOnlyDir(dir, canonicalNotePath) || isWithinReadOnlyDir(dir, cwd))
			) {
				throw new Error("refusing to write inside read-only extraSourceDirs");
			}
			const body = noteText(String(params.title), String(params.markdown), sources);
			await writeFileAtomic(path, body, { mkdir: true });
			const noteSha256 = createHash("sha256").update(body, "utf8").digest("hex");
			return versionedResult({
				path: relative(cwd, path).split(sep).join("/"),
				status: "written",
				title: String(params.title).trim(),
				slug,
				note_sha256: noteSha256,
				source_ids: ids,
				delivery_receipt: {
					sources: sources.map((source) => ({
						path: source.file,
						sha256: source.hash,
						title: source.title,
						uri: source.uri,
					})),
				},
				scientificallyVerified: false,
			});
		},
	});
}
