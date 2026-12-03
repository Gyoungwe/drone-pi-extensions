import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import type { KnowledgeConfigApi } from "./config.js";
import { readNoteFile } from "./files.js";
import { containedVaultFile } from "./vault-paths.js";
import type { WikiReviewPorts } from "./wiki-review-ports.js";

export const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** The read half of the local review store; the read-only entry uses only this. */
export interface WikiReviewReader {
	state: Pick<WikiReviewPorts["state"], "read" | "list">;
	files: Pick<WikiReviewPorts["files"], "read">;
	statePath(path: string): Promise<string>;
}

export function createLocalWikiReviewReader(
	config: Pick<KnowledgeConfigApi, "knowledgeDirectory">,
): WikiReviewReader {
	async function statePath(path: string) {
		const root = config.knowledgeDirectory();
		if (!root) throw new Error("No application knowledge directory");
		return containedVaultFile(root, path);
	}
	return {
		statePath,
		state: {
			async read(path) {
				const full = await statePath(path);
				let bytes: Buffer;
				try {
					const info = await lstat(full);
					if (!info.isFile() || info.isSymbolicLink()) throw new Error("Expected a regular review record");
					bytes = await readFile(full);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
					throw error;
				}
				if (bytes.length > 256 * 1024) throw new Error("Wiki proposal exceeds its storage budget");
				return { value: JSON.parse(bytes.toString("utf8")), version: digest(bytes) };
			},
			async list(path) {
				return readdir(await statePath(path));
			},
		},
		files: {
			async read(binding, path) {
				try {
					return await readNoteFile(binding.vault, path);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
					throw error;
				}
			},
		},
	};
}
