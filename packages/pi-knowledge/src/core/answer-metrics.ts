import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AnswerMetricsStorage } from "./ui-state.js";

/** Small host-observed telemetry next to the package data (never inside the Vault). */
export const answerMetricsPath = (directory: string) => join(directory, "answer-metrics.json");

export async function readAnswerMetrics(directory: string): ReturnType<AnswerMetricsStorage["read"]> {
	let raw: string;
	try {
		raw = await readFile(answerMetricsPath(directory), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	return { value: JSON.parse(raw), version: createHash("sha256").update(raw).digest("hex") };
}
