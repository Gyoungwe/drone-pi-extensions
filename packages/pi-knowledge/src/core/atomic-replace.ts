import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";

/**
 * Temp write + rename only; callers keep their own hash/CAS precondition before calling.
 * Own module (not core/files.ts) because the read-only entry bundles files.ts and must not import write APIs.
 */
export async function atomicReplace(path: string, content: string): Promise<void> {
	await writeFileAtomic(path, content);
}
