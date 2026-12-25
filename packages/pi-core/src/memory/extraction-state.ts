/**
 * PM-474: Data-before-Index and strict tri-state memory extraction status.
 * - Never represent extraction outcome as a boolean: always distinguish
 *   `extracted | nothing-to-keep | skipped-unavailable`.
 * - Only `skipped-unavailable` is eligible for automatic retry when models/dependencies recover.
 * - Transparent Markdown persistence always runs before optional vector indexing and never fails
 *   or drops text when an embedding model is unavailable.
 */

import type { MemoryChange } from "./store.js";

export const MEMORY_EXTRACTION_STATUSES = ["extracted", "nothing-to-keep", "skipped-unavailable"] as const;

export type MemoryExtractionStatus = (typeof MEMORY_EXTRACTION_STATUSES)[number];

export interface MemoryExtractionStateRecord {
	readonly status: MemoryExtractionStatus;
	readonly reason?: string;
	readonly updatedAt: string;
	readonly attempts: number;
}

export interface CreateExtractionStateOptions {
	readonly reason?: string;
	readonly updatedAt?: string;
	readonly attempts?: number;
}

export interface DataBeforeIndexResult<TIndexResult = void> {
	readonly change: MemoryChange;
	readonly indexed: boolean;
	readonly indexResult?: TIndexResult;
	readonly extractionStatus: MemoryExtractionStatus;
	readonly indexError?: string;
}

export function isMemoryExtractionStatus(value: unknown): value is MemoryExtractionStatus {
	return typeof value === "string" && (MEMORY_EXTRACTION_STATUSES as readonly string[]).includes(value);
}

/**
 * Only `skipped-unavailable` is eligible for automatic retry:
 * - `extracted` already succeeded (do not duplicate);
 * - `nothing-to-keep` was evaluated and had nothing durable (do not spin repeatedly);
 * - `skipped-unavailable` failed due to model/dependency unavailability (must retry later).
 */
export function shouldRetryExtraction(
	input: MemoryExtractionStatus | Pick<MemoryExtractionStateRecord, "status"> | undefined,
): boolean {
	const status = typeof input === "string" ? input : input?.status;
	return status === "skipped-unavailable";
}

export function createExtractionState(
	status: MemoryExtractionStatus,
	options: CreateExtractionStateOptions = {},
): MemoryExtractionStateRecord {
	if (!isMemoryExtractionStatus(status)) {
		throw new Error(`Invalid memory extraction status: ${String(status)}`);
	}
	const reason = options.reason?.trim() || undefined;
	const updatedAt = options.updatedAt?.trim() || new Date().toISOString();
	const attempts =
		typeof options.attempts === "number" && Number.isInteger(options.attempts) && options.attempts >= 1
			? options.attempts
			: 1;
	return {
		status,
		...(reason ? { reason } : {}),
		updatedAt,
		attempts,
	};
}

/**
 * Advance an extraction state record while preserving attempt counts and preventing accidental
 * regression of an already `extracted` turn into `skipped-unavailable` or `nothing-to-keep`.
 */
export function transitionExtractionState(
	previous: MemoryExtractionStateRecord | undefined,
	nextStatus: MemoryExtractionStatus,
	options: Omit<CreateExtractionStateOptions, "attempts"> = {},
): MemoryExtractionStateRecord {
	if (!isMemoryExtractionStatus(nextStatus)) {
		throw new Error(`Invalid memory extraction status: ${String(nextStatus)}`);
	}
	if (previous?.status === "extracted" && nextStatus !== "extracted") {
		throw new Error(`Cannot downgrade extracted memory state to "${nextStatus}"; extracted is terminal.`);
	}
	return createExtractionState(nextStatus, {
		...options,
		attempts: (previous?.attempts ?? 0) + 1,
	});
}

/**
 * PM-474 Data-before-Index guard:
 * 1. Persist the transparent Markdown memory first via `saveMarkdown()`.
 * 2. Attempt optional indexing (`indexEntry`). If unavailable or throwing, NEVER drop the saved
 *    Markdown memory; return `indexed: false` with `extractionStatus: "skipped-unavailable"` so
 *    indexing can be retried once the embedding model recovers.
 */
export async function saveMemoryDataBeforeIndex<TIndexResult = void>(
	saveMarkdown: () => MemoryChange,
	indexEntry?: (change: MemoryChange) => Promise<TIndexResult>,
): Promise<DataBeforeIndexResult<TIndexResult>> {
	const change = saveMarkdown();
	if (!indexEntry) {
		return {
			change,
			indexed: false,
			extractionStatus: "skipped-unavailable",
			indexError: "embedding-indexer-unavailable",
		};
	}
	try {
		const indexResult = await indexEntry(change);
		return {
			change,
			indexed: true,
			indexResult,
			extractionStatus: "extracted",
		};
	} catch (error) {
		return {
			change,
			indexed: false,
			extractionStatus: "skipped-unavailable",
			indexError: error instanceof Error ? error.message : String(error),
		};
	}
}
