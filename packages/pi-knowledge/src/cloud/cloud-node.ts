import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { KnowledgeConfigApi } from "../core/config.js";
import { CloudError, type CloudHttp, type CloudVault } from "./cloud.js";
import type { CloudCredential } from "./cloud-config.js";
import { cloudNotePath } from "./cloud-paths.js";

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function errorCode(error: unknown): unknown {
	return error && typeof error === "object" && "code" in error
		? (error as { code?: unknown }).code
		: undefined;
}

/** Basic-auth WebDAV over fetch. Redirects are not followed so credentials never leave the origin. */
export function createFetchCloudHttp(
	endpoint: string,
	credential: CloudCredential,
	signal?: AbortSignal,
): CloudHttp {
	const authorization = `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString("base64")}`;
	return {
		async request(input) {
			const response = await fetch(`${endpoint}/${input.path}`, {
				method: input.method,
				headers: { ...input.headers, Authorization: authorization },
				...(input.body === undefined ? {} : { body: input.body }),
				redirect: "manual",
				signal,
			});
			const headers: Record<string, string> = {};
			response.headers.forEach((value, name) => {
				headers[name.toLowerCase()] = value;
			});
			return { status: response.status, headers, body: new Uint8Array(await response.arrayBuffer()) };
		},
	};
}

/** Resolve a Vault-relative note path, refusing anything that escapes the real Vault directory. */
async function containedPath(vault: string, path: string): Promise<string> {
	const root = await realpath(vault);
	const target = join(root, ...cloudNotePath(path).split("/"));
	let parent = dirname(target);
	for (;;) {
		try {
			parent = await realpath(parent);
			break;
		} catch (error) {
			if (errorCode(error) !== "ENOENT" || dirname(parent) === parent) throw error;
			parent = dirname(parent);
		}
	}
	const inside = relative(root, parent);
	if (inside.startsWith("..") || inside.split(sep).includes("..")) throw new CloudError("forbidden");
	return target;
}

async function atomicReplace(path: string, content: string): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	await writeFile(temporary, content, { flag: "wx" });
	try {
		await rename(temporary, path);
	} catch (error) {
		await unlink(temporary);
		throw error;
	}
}

/** Local Vault port for sync: hash-checked replaces, create-only new files, readback by the caller. */
export function createNodeCloudVault(config: Pick<KnowledgeConfigApi, "readKnowledgeBinding">): CloudVault {
	return {
		readBinding: (options) => config.readKnowledgeBinding(options),
		async readNote(vault, path) {
			const bytes = await readFile(await containedPath(vault, path));
			return { text: bytes.toString("utf8"), hash: sha256(bytes) };
		},
		containedFile: (vault, path) => containedPath(vault, path),
		async createFileOnly(path, content) {
			await mkdir(dirname(path), { recursive: true });
			try {
				await writeFile(path, content, { flag: "wx" });
				return true;
			} catch (error) {
				if (errorCode(error) === "EEXIST") return false;
				throw error;
			}
		},
		async replaceFile(path, content, { expectedHash }) {
			if (expectedHash === undefined) throw new CloudError("protocol");
			if (sha256(await readFile(path)) !== expectedHash) throw new CloudError("conflict");
			await atomicReplace(path, content);
		},
		isConflict: (error) => error instanceof CloudError && error.code === "conflict",
	};
}
