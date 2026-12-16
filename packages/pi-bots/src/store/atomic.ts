import { existsSync, readFileSync } from "node:fs";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { withFileLockSync } from "@gyoungwe/node-runtime/file-lock";
import { writeFileAtomicSync } from "@gyoungwe/node-runtime/fs-atomic";

export function writeFileAtomic(filePath: string, content: string): void {
	writeFileAtomicSync(filePath, content, { mkdir: true, verify: true });
}

export { readJsonSafe } from "@gyoungwe/node-runtime/json-guard";

export function sha256File(filePath: string): string | undefined {
	if (!existsSync(filePath)) return undefined;
	return sha256Hex(readFileSync(filePath));
}
export function withIndexLock<Result>(path: string, fn: () => Result): Result {
	return withFileLockSync(`${path}.lock`, fn);
}
