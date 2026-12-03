import { randomUUID } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";

/**
 * Temp write + rename only; callers keep their own hash/CAS precondition before calling.
 * Own module (not core/files.ts) because the read-only entry bundles files.ts and must not import write APIs.
 */
export async function atomicReplace(path: string, content: string): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	await writeFile(temporary, content, { flag: "wx" });
	try {
		await rename(temporary, path);
	} catch (error) {
		await unlink(temporary);
		throw error;
	}
}
