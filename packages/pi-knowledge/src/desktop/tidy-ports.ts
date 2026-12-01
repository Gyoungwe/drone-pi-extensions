import type { PluginRuntimeCapabilities } from "@gyoungwe/plugin-api/runtime";
import type { HostMoveResult, TidyVaultPorts } from "../core/kb-tidy-apply.js";

/** The host's refusals for a capability name it never registered and for a registered one's bad input. */
const NOT_REGISTERED = "Plugin capability is not registered";
const INVALID_INPUT = "Invalid plugin capability input";

/**
 * Whether the host offers a capability. An empty input fails the host's schema check before any
 * approval or side effect, so the probe only tells a missing capability from an existing one.
 * Remove once plugin-api 3.1 exports the batch-move contract and the host lists capabilities.
 */
export async function hostHasCapability(
	capabilities: PluginRuntimeCapabilities,
	name: string,
): Promise<boolean> {
	try {
		await capabilities.call(name, {});
	} catch (error) {
		const message = (error as Error).message;
		if (message.startsWith(NOT_REGISTERED)) return false;
		if (message.startsWith(INVALID_INPUT)) return true;
		throw error;
	}
	throw new Error(`${name} accepted an empty probe`);
}

interface BinaryRead {
	base64: string;
	sha256: string;
	version: { mtimeMs: number };
}

/** The granted Vault root through host capabilities; `withMoves` also probes for `files.moveBatch`. */
export async function createBrokerTidyVault(
	capabilities: PluginRuntimeCapabilities,
	vault: string,
	withMoves = false,
): Promise<TidyVaultPorts> {
	const { handle: root } = (await capabilities.call("roots.resolve", { path: vault, kind: "files" })) as {
		handle: string;
	};
	const moves = withMoves && (await hostHasCapability(capabilities, "files.moveBatch"));
	return {
		async read(path) {
			try {
				const result = (await capabilities.call("files.readBinary", { root, path })) as BinaryRead;
				const bytes = Buffer.from(result.base64, "base64");
				return { bytes, sha256: result.sha256, mtimeMs: result.version.mtimeMs };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		},
		async write(path, text, expectedHash) {
			await capabilities.call("files.writeText", { root, path, text, expectedHash });
		},
		async ensureDirectory(path) {
			await capabilities.call("files.ensureDirectory", { root, path });
		},
		moveBatch: moves
			? async (list) => (await capabilities.call("files.moveBatch", { root, moves: list })) as HostMoveResult
			: null,
		undoMoveBatch: moves
			? async (batchId) =>
					(await capabilities.call("files.undoMoveBatch", { root, batchId })) as HostMoveResult
			: null,
	};
}
