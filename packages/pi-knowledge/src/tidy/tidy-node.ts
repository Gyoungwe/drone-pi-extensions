import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { TidyVaultPorts } from "../core/kb-tidy-apply.js";

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function errorCode(error: unknown): unknown {
	return error && typeof error === "object" && "code" in error
		? (error as { code?: unknown }).code
		: undefined;
}

/** Vault-relative path inside the real Vault directory; `..` and absolute paths are refused. */
function inside(root: string, path: string): string {
	const target = join(root, ...path.split("/"));
	const rel = relative(root, target);
	if (!path || rel.startsWith("..") || rel.split(sep).includes("..") || rel === "")
		throw new Error(`Tidy path escapes the Vault: ${path}`);
	return target;
}

/**
 * The Vault for tidy in plain Pi: hash-checked atomic writes. Batch moves need a host that can
 * undo them as one batch, so they stay suggestions here (`moveBatch: null`).
 */
export async function createNodeTidyVault(vault: string): Promise<TidyVaultPorts> {
	const root = await realpath(vault);
	return {
		async read(path) {
			const target = inside(root, path);
			try {
				const [bytes, info] = await Promise.all([readFile(target), stat(target)]);
				return { bytes, sha256: sha256(bytes), mtimeMs: info.mtimeMs };
			} catch (error) {
				if (errorCode(error) === "ENOENT") return null;
				throw error;
			}
		},
		async write(path, text, expectedHash) {
			const target = inside(root, path);
			const current = await readFile(target).catch((error: unknown) => {
				if (errorCode(error) === "ENOENT") return null;
				throw error;
			});
			if ((current ? sha256(current) : null) !== expectedHash)
				throw new Error("Vault file changed; reread before writing");
			const temporary = `${target}.${randomUUID()}.tmp`;
			await writeFile(temporary, text, { flag: "wx" });
			try {
				await rename(temporary, target);
			} catch (error) {
				await unlink(temporary);
				throw error;
			}
		},
		async ensureDirectory(path) {
			await mkdir(dirname(inside(root, `${path}/.keep`)), { recursive: true });
		},
		moveBatch: null,
		undoMoveBatch: null,
	};
}
