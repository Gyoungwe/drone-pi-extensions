import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { writeJsonAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import type { TopicDocument } from "./topic-memory-store.js";

/** Atomic topic-memory write; only the full entry loads this module. */
export async function writeTopicDocument(path: string, value: TopicDocument) {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await writeJsonAtomic(path, value, { mode: 0o600 });
}
