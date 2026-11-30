import { canRead } from "./files.js";
import {
	digest,
	TOPIC_MEMORY_LIMITS,
	type TopicSource,
	text,
	validateSource,
} from "./topic-memory-schema.js";

function runDigest(summary: unknown, sources: readonly (TopicSource | null)[]) {
	return digest(
		JSON.stringify({
			summary: text(summary, TOPIC_MEMORY_LIMITS.maxSummaryChars),
			sources: sources
				.filter((source) => source !== null)
				.sort((a, b) => a.path.localeCompare(b.path) || a.hash.localeCompare(b.hash)),
		}),
	);
}

/**
 * Identity of one delivered run. Every source is scope-checked against the caller's project the same
 * way topic sources are (out-of-scope ones are left out), and order does not matter.
 */
export function topicRunHash(
	summary: unknown,
	sources: readonly unknown[] = [],
	project: string | null = null,
) {
	return runDigest(
		summary,
		sources.map((source) => validateSource(source, project)),
	);
}

/**
 * Only for matching run hashes stored before T648; never write it. It reproduces the old
 * `sources.map(validateSource)` defect, where Array.map passed the element index as the project:
 * the first source counted whatever project it belonged to, and later entries kept shared notes only.
 * TODO(T648): delete once stored topic memories no longer carry pre-T648 `lastRunHash`/`recentRuns`
 * values (needs an owner decision, since the store keeps no hash version).
 */
export function legacyTopicRunHash(summary: unknown, sources: readonly unknown[] = []) {
	return runDigest(
		summary,
		sources.map((source, index) => {
			const valid = validateSource(source);
			return valid && (index === 0 || canRead(valid.path, null)) ? valid : null;
		}),
	);
}
