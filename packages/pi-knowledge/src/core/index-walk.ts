import { allowedSegment } from "./files.js";
import type { KnowledgeIndexFiles } from "./index-runtime-ports.js";

/** Every Markdown path the index reads: allowed segments only, never through a symlink. */
export async function* walkNotes(
	files: KnowledgeIndexFiles,
	directory: string,
	prefix = "",
): AsyncGenerator<string> {
	for (const entry of await files.list(directory)) {
		if (!allowedSegment(entry.name) || entry.kind === "symlink") continue;
		const path = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.kind === "directory") yield* walkNotes(files, path, path);
		else if (entry.kind === "file" && path.endsWith(".md")) yield path;
	}
}
