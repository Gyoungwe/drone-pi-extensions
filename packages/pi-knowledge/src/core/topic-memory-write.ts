import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TopicDocument } from "./topic-memory-store.js";

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Atomic topic-memory write; only the full entry loads this module. */
export async function writeTopicDocument(path: string, value: TopicDocument) {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temp = join(dirname(path), `.${randomUUID()}.tmp`);
	try {
		await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		await rename(temp, path);
	} finally {
		await unlink(temp).catch((error) => {
			if (errorCode(error) !== "ENOENT") throw error;
		});
	}
}
