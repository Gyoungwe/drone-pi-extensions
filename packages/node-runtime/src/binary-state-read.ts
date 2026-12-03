import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { PluginBinaryStateReadResult } from "./contracts.js";

/** Read half of binary state: imports no write API, so read-only extension entries can bundle it. */
export const MAX_BINARY_BYTES = 4 * 1024 * 1024;
/** Functions originate only in a trusted Node adapter; no JSON grants paths or caller authority. */
export interface BinaryStateReadAccess {
	resolvePath(relativePath: string): Promise<string>;
	checkRoot(): Promise<void>;
}
function sameFile(left: Stats, right: Stats): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeMs === right.mtimeMs &&
		left.ctimeMs === right.ctimeMs
	);
}
export async function binarySnapshot(path: string, access: BinaryStateReadAccess) {
	const filePath = await access.resolvePath(path);
	const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const before = await file.stat();
		if (!before.isFile()) throw new Error("Binary state requires a regular file");
		if (before.size > MAX_BINARY_BYTES) throw new Error("Binary state exceeds the 4 MiB limit");
		const bytes = Buffer.alloc(before.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const result = await file.read(bytes, offset, bytes.length - offset, offset);
			if (!result.bytesRead) break;
			offset += result.bytesRead;
		}
		const after = await file.stat(),
			current = await lstat(await access.resolvePath(path));
		if (!sameFile(before, after) || !sameFile(after, current) || offset !== before.size)
			throw new Error("Binary state changed during read");
		const value = bytes.subarray(0, offset);
		return {
			kind: "value" as const,
			base64: value.toString("base64"),
			version: createHash("sha256").update(value).digest("hex"),
		};
	} finally {
		await file.close();
	}
}
export async function readBinaryStateFile(
	path: string,
	access: BinaryStateReadAccess,
): Promise<PluginBinaryStateReadResult> {
	try {
		return await binarySnapshot(path, access);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		await access.checkRoot();
		return { kind: "missing", version: null };
	}
}
