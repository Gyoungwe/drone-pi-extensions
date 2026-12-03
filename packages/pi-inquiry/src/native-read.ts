import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { BinaryStateReadResult } from "./ports.js";

/**
 * Read half of node-runtime's binary-state helper. It lives here because esbuild keeps every named
 * `node:fs/promises` import of a bundled module, so importing the shared helper would put its write
 * APIs into the read-only entry. Same snapshot rules: no symlinks, at most 4 MiB, stable across the read.
 */
const MAX_BYTES = 4 * 1024 * 1024;
export interface ReadAccess {
	resolvePath(relativePath: string): Promise<string>;
	checkRoot(): Promise<void>;
}
const same = (left: Stats, right: Stats) =>
	left.dev === right.dev &&
	left.ino === right.ino &&
	left.size === right.size &&
	left.mtimeMs === right.mtimeMs &&
	left.ctimeMs === right.ctimeMs;

async function snapshot(path: string, access: ReadAccess): Promise<BinaryStateReadResult> {
	const file = await open(await access.resolvePath(path), constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const before = await file.stat();
		if (!before.isFile()) throw new Error("Binary state requires a regular file");
		if (before.size > MAX_BYTES) throw new Error("Binary state exceeds the 4 MiB limit");
		const bytes = Buffer.alloc(before.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const result = await file.read(bytes, offset, bytes.length - offset, offset);
			if (!result.bytesRead) break;
			offset += result.bytesRead;
		}
		const after = await file.stat(),
			current = await lstat(await access.resolvePath(path));
		if (!same(before, after) || !same(after, current) || offset !== before.size)
			throw new Error("Binary state changed during read");
		const value = bytes.subarray(0, offset);
		return {
			kind: "value",
			base64: value.toString("base64"),
			version: createHash("sha256").update(value).digest("hex"),
		};
	} finally {
		await file.close();
	}
}

export async function readStateFile(path: string, access: ReadAccess): Promise<BinaryStateReadResult> {
	try {
		return await snapshot(path, access);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		await access.checkRoot();
		return { kind: "missing", version: null };
	}
}
