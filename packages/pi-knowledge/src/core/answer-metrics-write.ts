import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { answerMetricsPath, readAnswerMetrics } from "./answer-metrics.js";

/** Version-checked atomic write; only the full entry loads this module. */
export async function writeAnswerMetrics(directory: string, value: unknown, expectedVersion: string | null) {
	if (((await readAnswerMetrics(directory))?.version ?? null) !== expectedVersion)
		throw new Error("Knowledge answer metrics changed; retry the count");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const temporary = `${answerMetricsPath(directory)}.${randomUUID()}.tmp`;
	await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
	await rename(temporary, answerMetricsPath(directory));
}
