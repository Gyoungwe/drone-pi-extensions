import { mkdir } from "node:fs/promises";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { answerMetricsPath, readAnswerMetrics } from "./answer-metrics.js";

/** Version-checked atomic write; only the full entry loads this module. */
export async function writeAnswerMetrics(directory: string, value: unknown, expectedVersion: string | null) {
	if (((await readAnswerMetrics(directory))?.version ?? null) !== expectedVersion)
		throw new Error("Knowledge answer metrics changed; retry the count");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await writeFileAtomic(answerMetricsPath(directory), JSON.stringify(value), { mode: 0o600 });
}
