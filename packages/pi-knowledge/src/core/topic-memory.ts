import { type ClaimSetComparison, compareClaimSets, type KnowledgeClaim } from "./claim-conflicts.js";
import { type KnowledgeBinding, type KnowledgeConfigApi, knowledgeDirectory } from "./config.js";
import { canRead, readNoteFile, validateNote } from "./files.js";
import { compatibilityKnowledgeRuntimeHost, type KnowledgeRuntimeHost } from "./runtime-host.js";
import {
	conflictRecord,
	digest,
	normalizeClaim,
	normalizeTopic,
	safeInteger,
	slug,
	TOPIC_MEMORY_LIMITS,
	TOPIC_MEMORY_VERSION,
	type TopicRecord,
	type TopicSource,
	text,
	validateSource,
} from "./topic-memory-schema.js";
import {
	atomicWrite,
	blank,
	ensureWithin,
	memoryPath,
	projectKey,
	readDocument,
	requireDirectory,
	type TopicDocument,
	validateDocument,
} from "./topic-memory-store.js";

export {
	TOPIC_MEMORY_LIMITS,
	TOPIC_MEMORY_VERSION,
	type TopicClaim,
	type TopicConflict,
	type TopicRecord,
	type TopicSource,
	type TopicStatus,
} from "./topic-memory-schema.js";
export type { TopicDocument } from "./topic-memory-store.js";

export interface TopicMemoryStorage {
	readonly key: string;
	read(): Promise<unknown | null>;
	write(value: unknown, expectedRevision: number): Promise<void>;
	readSource(path: string): ReturnType<typeof readNoteFile>;
}
export type TopicMemoryStorageFactory = (binding: KnowledgeBinding, project: string) => TopicMemoryStorage;
export interface TopicMemoryOptions {
	binding?: KnowledgeBinding | null;
	project?: string;
	directory?: string | null;
}
/** Tool metadata for update(); unknown keys are rejected at runtime. */
export type TopicUpdateInput = Readonly<Record<string, unknown>>;
/** One delivered run; list fields are re-normalized by normalizeTopic. */
export interface TopicRecordInput {
	topicId?: string;
	title?: string;
	summary?: string;
	sources?: readonly TopicSource[];
	claims?: readonly KnowledgeClaim[];
	aliases?: readonly unknown[];
	entities?: readonly unknown[];
	unresolvedQuestions?: readonly unknown[];
	artifacts?: readonly unknown[];
	proposalIds?: readonly unknown[];
	keyFindings?: readonly unknown[];
	sessionId?: string | null;
	runHash?: string | null;
	lastRunId?: string | null;
}
export interface TopicClassificationBase {
	lastRunHash?: string | null;
	recentRuns?: readonly string[];
	sources?: readonly TopicSource[];
	claims?: readonly KnowledgeClaim[];
}
export type TopicCompact = ReturnType<typeof compact>;
export interface TopicReceipt {
	classification: ReturnType<typeof classifyTopic>;
	revision?: number;
	topic: TopicCompact;
	changed: boolean;
}

export function classifyTopic(
	existing: TopicClassificationBase | null | undefined,
	incoming: Pick<TopicRecordInput, "runHash" | "sources" | "claims">,
) {
	if (!existing) return "new";
	if (
		incoming.runHash &&
		(incoming.runHash === existing.lastRunHash || existing.recentRuns?.includes(incoming.runHash))
	)
		return "duplicate";
	const oldSources = new Map((existing.sources || []).map((source) => [source.path, source.hash]));
	const changed = (incoming.sources || []).some(
		(source) => oldSources.has(source.path) && oldSources.get(source.path) !== source.hash,
	);
	if (changed) return "stale";
	const previousClaims = existing.claims || [];
	const incomingClaims = incoming.claims || [];
	if (
		previousClaims.length &&
		incomingClaims.length &&
		compareClaimSets(previousClaims, incomingClaims).some((comparison) => comparison.blocking)
	)
		return "conflict-candidate";
	// Text similarity cannot establish a scientific contradiction.
	return "additional";
}

function compact(topic: TopicRecord) {
	return {
		id: topic.id,
		title: topic.title,
		aliases: topic.aliases,
		summary: topic.summary.slice(0, TOPIC_MEMORY_LIMITS.maxContextChars),
		entities: topic.entities,
		unresolvedQuestions: topic.unresolvedQuestions,
		sources: topic.sources,
		artifacts: topic.artifacts,
		status: topic.status,
		// Normalized records never carry a revision; the key keeps the receipt shape unchanged.
		revision: undefined,
		updatedAt: topic.updatedAt,
		lastRunHash: topic.lastRunHash,
		lastRunId: topic.lastRunId,
		recentRuns: topic.recentRuns,
		proposalIds: topic.proposalIds,
		keyFindings: topic.keyFindings,
		claims: topic.claims,
		conflicts: topic.conflicts,
		history: topic.history,
	};
}

function createTopicMemoryWithHost(
	runtime: Pick<KnowledgeRuntimeHost, "runRuntimeExclusive">,
	config: Pick<KnowledgeConfigApi, "knowledgeDirectory"> | undefined,
	{ binding, project, directory = config?.knowledgeDirectory() }: TopicMemoryOptions = {},
	storageFactory?: TopicMemoryStorageFactory,
) {
	if (!binding?.vaultId) throw new Error("Topic memory requires a bound Vault");
	const scope = { vaultId: binding.vaultId, project: projectKey(project) };
	const storage = storageFactory?.(binding, scope.project);
	const path = storage ? storage.key : memoryPath(requireDirectory(directory), scope.vaultId, scope.project);
	const read = async () => {
		if (storage) {
			const value = await storage.read();
			if (value === null) return blank(scope.vaultId, scope.project);
			if (Buffer.byteLength(JSON.stringify(value)) > TOPIC_MEMORY_LIMITS.maxFileBytes)
				throw new Error("Topic memory file exceeds size limit");
			return validateDocument(value, scope.vaultId, scope.project);
		}
		await ensureWithin(requireDirectory(directory), path);
		return readDocument(path, scope.vaultId, scope.project);
	};
	const mutate = async (
		expectedRevision: number | null | undefined,
		updater: (doc: TopicDocument) => TopicDocument,
	) =>
		runtime.runRuntimeExclusive("topic-memory", path, async () => {
			const current = await read();
			if (
				expectedRevision !== undefined &&
				expectedRevision !== null &&
				current.revision !== expectedRevision
			)
				throw new Error("Topic memory revision changed");
			const next = updater(structuredClone(current));
			if (next?.__topicNoop) return current;
			const value = validateDocument(
				{
					...next,
					version: TOPIC_MEMORY_VERSION,
					vaultId: scope.vaultId,
					project: scope.project,
					revision: current.revision + 1,
					updatedAt: new Date().toISOString(),
				},
				scope.vaultId,
				scope.project,
			);
			if (value.topics.length > TOPIC_MEMORY_LIMITS.maxTopics) {
				const archived = value.topics.filter((topic) => topic.status === "archived");
				if (!archived.length)
					throw new Error("Topic memory quota exceeded; archive a topic before adding another");
				const remove = value.topics.length - TOPIC_MEMORY_LIMITS.maxTopics;
				const evict = new Set(archived.slice(-remove).map((topic) => topic.id));
				value.topics = value.topics.filter((topic) => !evict.has(topic.id));
			}
			if (storage) await storage.write(value, current.revision);
			else await atomicWrite(path, value);
			return value;
		});
	const context = (topic: TopicRecord) => {
		const value = {
			id: topic.id,
			title: topic.title,
			entities: topic.entities.slice(0, 12),
			summary: topic.summary.slice(0, 900),
			claims: topic.claims.slice(-6).map((claim) => ({
				claim: claim.claim,
				subject: claim.subject,
				predicate: claim.predicate,
				value: claim.value,
				organism: claim.organism,
				tissue: claim.tissue,
				stage: claim.stage,
				method: claim.method,
				relation: claim.relation,
			})),
			conflicts: topic.conflicts.slice(-4),
		};
		let output = JSON.stringify(value);
		if (output.length > TOPIC_MEMORY_LIMITS.maxContextChars)
			output = JSON.stringify({
				...value,
				summary: value.summary.slice(0, 400),
				entities: value.entities.slice(0, 6),
			});
		if (output.length > TOPIC_MEMORY_LIMITS.maxContextChars)
			output = JSON.stringify({
				id: value.id,
				title: value.title,
				entities: value.entities.slice(0, 3),
			});
		return output;
	};
	return {
		path,
		scope,
		read,
		list: async (query = "", { includeArchived = false }: { includeArchived?: boolean } = {}) => {
			const doc = await read();
			const q = text(query, 180).toLowerCase();
			return {
				revision: doc.revision,
				topics: doc.topics
					.filter((topic) => includeArchived || topic.status !== "archived")
					.filter(
						(topic) =>
							!q ||
							[topic.id, topic.title, ...topic.aliases].some((value) => value.toLowerCase().includes(q)),
					)
					.map(compact),
			};
		},
		get: async (idOrName: string) => {
			const doc = await read();
			const q = text(idOrName, 180).toLowerCase();
			const matches = doc.topics.filter((topic) =>
				[topic.id, topic.title, ...topic.aliases].some((value) => value.toLowerCase() === q),
			);
			return { revision: doc.revision, matches: matches.map(compact) };
		},
		context: async (topic: string | TopicRecord) => {
			const doc = await read();
			const item = typeof topic === "string" ? doc.topics.find((x) => x.id === topic) : topic;
			return item ? context(item) : null;
		},
		refreshSourceCheck: async (topicId: string) => {
			const doc = await read();
			const topic = doc.topics.find((item) => item.id === text(topicId, 120));
			if (!topic) throw new Error("Topic not found");
			const stale: { path: string; reason: string }[] = [];
			for (const source of topic.sources) {
				try {
					validateNote(source.path);
					if (!canRead(source.path, scope.project) || /(?:^|\/)(?:Runs|Explainers)\//i.test(source.path)) {
						stale.push({ path: source.path, reason: "out-of-scope" });
						continue;
					}
					const current = storage
						? await storage.readSource(source.path)
						: await readNoteFile(binding.vault, source.path);
					if (current.hash !== source.hash) stale.push({ path: source.path, reason: "changed" });
				} catch {
					stale.push({ path: source.path, reason: "missing-or-invalid" });
				}
			}
			if (stale.length && topic.status !== "stale") {
				await mutate(undefined, (value) => {
					const current = value.topics.find((item) => item.id === topic.id);
					if (current) current.status = "stale";
					return value;
				});
			}
			return {
				topic: {
					...compact(topic),
					status: stale.length ? "stale" : topic.status,
				},
				stale,
				status: stale.length ? "stale" : topic.status,
			};
		},
		link: async (
			topicId: string,
			{
				proposalIds = [],
				artifacts = [],
			}: { proposalIds?: readonly string[]; artifacts?: readonly string[] } = {},
		) =>
			mutate(undefined, (doc) => {
				const topic = doc.topics.find((item) => item.id === text(topicId, 120));
				if (!topic) throw new Error("Topic not found");
				topic.proposalIds = [...new Set([...(topic.proposalIds || []), ...proposalIds])].slice(-12);
				topic.artifacts = [...new Set([...(topic.artifacts || []), ...artifacts])].slice(
					-TOPIC_MEMORY_LIMITS.maxArtifacts,
				);
				topic.updatedAt = new Date().toISOString();
				return doc;
			}),
		update: async (input: TopicUpdateInput, expectedRevision: number | undefined) => {
			if (!safeInteger(expectedRevision)) throw new Error("expectedRevision is required");
			return mutate(expectedRevision, (doc) => {
				const allowed = new Set([
					"id",
					"title",
					"summary",
					"aliases",
					"entities",
					"unresolvedQuestions",
					"keyFindings",
					"claims",
				]);
				for (const key of Object.keys(input || {}))
					if (!allowed.has(key)) throw new Error(`Unsupported topic metadata field: ${key}`);
				const id = text(input.id, 120);
				if (!id) throw new Error("Topic id is required");
				const index = doc.topics.findIndex((topic) => topic.id === id);
				const previous = index >= 0 ? doc.topics[index] : null;
				const incomingClaims = Array.isArray(input.claims)
					? input.claims
							.map((claim) => normalizeClaim(claim, scope.project))
							.filter((claim) => claim !== null)
					: [];
				const claimComparisons = compareClaimSets(previous?.claims || [], incomingClaims);
				const merged = normalizeTopic(
					{
						...previous,
						...input,
						...(claimComparisons.some((comparison) => comparison.blocking)
							? { status: "conflict-candidate" }
							: previous?.status === "conflict-candidate"
								? { status: "conflict-candidate" }
								: {}),
						conflicts: [...(previous?.conflicts || []), ...claimComparisons.map(conflictRecord)],
						id,
						createdAt: previous?.createdAt || new Date().toISOString(),
						updatedAt: new Date().toISOString(),
					},
					scope.vaultId,
					scope.project,
				);
				if (index >= 0) doc.topics[index] = merged;
				else doc.topics.unshift(merged);
				return doc;
			});
		},
		archive: async (id: unknown, expectedRevision: number | undefined) => {
			if (!safeInteger(expectedRevision)) throw new Error("expectedRevision is required");
			return mutate(expectedRevision, (doc) => {
				const topic = doc.topics.find((item) => item.id === text(id, 120));
				if (!topic) throw new Error("Topic not found");
				topic.status = "archived";
				topic.updatedAt = new Date().toISOString();
				return doc;
			});
		},
		record: async (input: TopicRecordInput, expectedRevision?: number) => {
			if (!input || typeof input !== "object") throw new Error("Invalid topic record input");
			let receipt: TopicReceipt | undefined;
			let claimComparisons: ClaimSetComparison[] = [];
			const next = await mutate(expectedRevision, (value) => {
				if (
					Array.isArray(input.sources) &&
					input.sources.some((source) => !validateSource(source, scope.project))
				)
					throw new Error("Invalid or out-of-scope topic source");
				const key = text(input.topicId || input.title, 180).toLowerCase();
				const matches = value.topics.filter((topic) =>
					[topic.id, topic.title, ...topic.aliases].some((v) => v.toLowerCase() === key),
				);
				if (matches.length > 1) throw new Error("Ambiguous topic identity; choose an exact topic id");
				const existing =
					matches[0] ||
					(input.topicId ? value.topics.find((topic) => topic.id === text(input.topicId, 120)) : null);
				const classification = classifyTopic(existing, input);
				if (classification === "duplicate" && existing) {
					receipt = {
						classification,
						revision: value.revision,
						topic: compact(existing),
						changed: false,
					};
					value.__topicNoop = true;
					return value;
				}
				const id =
					existing?.id ||
					text(input.topicId, 96) ||
					`${slug(input.title)}-${digest(input.title).slice(0, 8)}`;
				if (!/^[a-z0-9][a-z0-9_-]{0,95}$/i.test(id)) throw new Error("Invalid topic id");
				const index = value.topics.findIndex((topic) => topic.id === id);
				const prior = index >= 0 ? value.topics[index] : null;
				const priorClaims = prior?.claims || [];
				const incomingClaims = Array.isArray(input.claims)
					? input.claims
							.map((claim) => normalizeClaim(claim, scope.project))
							.filter((claim) => claim !== null)
					: [];
				claimComparisons = compareClaimSets(priorClaims, incomingClaims);
				const conflictRecords = claimComparisons.map(conflictRecord);
				const mergedClaims = [...priorClaims, ...incomingClaims].filter(
					(claim, claimIndex, all) =>
						all.findIndex(
							(candidate) =>
								candidate.sourcePath === claim.sourcePath &&
								candidate.sourceHash === claim.sourceHash &&
								candidate.claim === claim.claim,
						) === claimIndex,
				);
				const mergedSources: TopicSource[] = [];
				for (const source of [...(prior?.sources || []), ...(input.sources || [])]) {
					if (
						!validateSource(source, scope.project) ||
						mergedSources.some((item) => item.path === source.path && item.hash === source.hash)
					)
						continue;
					mergedSources.push(source);
				}
				mergedSources.splice(0, Math.max(0, mergedSources.length - TOPIC_MEMORY_LIMITS.maxSources));
				const updated = normalizeTopic(
					{
						...prior,
						...input,
						id,
						aliases: [...new Set([...(prior?.aliases || []), ...(input.aliases || [])])].slice(-12),
						entities: [...new Set([...(prior?.entities || []), ...(input.entities || [])])].slice(
							-TOPIC_MEMORY_LIMITS.maxEntities,
						),
						unresolvedQuestions: [
							...new Set([...(prior?.unresolvedQuestions || []), ...(input.unresolvedQuestions || [])]),
						].slice(-TOPIC_MEMORY_LIMITS.maxQuestions),
						artifacts: [...new Set([...(prior?.artifacts || []), ...(input.artifacts || [])])].slice(
							-TOPIC_MEMORY_LIMITS.maxArtifacts,
						),
						proposalIds: [...new Set([...(prior?.proposalIds || []), ...(input.proposalIds || [])])].slice(
							-12,
						),
						keyFindings: [...new Set([...(prior?.keyFindings || []), ...(input.keyFindings || [])])].slice(
							-16,
						),
						claims: mergedClaims,
						conflicts: [...(prior?.conflicts || []), ...conflictRecords].slice(
							-TOPIC_MEMORY_LIMITS.maxConflicts,
						),
						history: [
							...(prior?.history || []),
							...(prior?.summary ? [{ summary: prior.summary, updatedAt: prior.updatedAt }] : []),
						].slice(-TOPIC_MEMORY_LIMITS.maxHistory),
						sources: mergedSources,
						status:
							classification === "stale" || classification === "conflict-candidate"
								? classification
								: prior?.status === "conflict-candidate"
									? "conflict-candidate"
									: "active",
						lastRunHash: input.runHash || prior?.lastRunHash,
						recentRuns: input.runHash
							? [...new Set([...(prior?.recentRuns || []), input.runHash])].slice(
									-TOPIC_MEMORY_LIMITS.maxRecentRuns,
								)
							: prior?.recentRuns,
						updatedAt: new Date().toISOString(),
					},
					scope.vaultId,
					scope.project,
				);
				if (index >= 0) value.topics[index] = updated;
				else value.topics.unshift(updated);
				receipt = { classification, topic: compact(updated), changed: true };
				return value;
			});
			// mutate always runs the updater, which sets receipt on both of its return paths.
			const done = receipt;
			if (!done) throw new Error("Topic memory record produced no receipt");
			const stored = done.topic && next.topics.find((topic) => topic.id === done.topic.id);
			return {
				...done,
				...(claimComparisons.length ? { conflicts: claimComparisons } : {}),
				revision: next.revision,
				topic: stored ? compact(stored) : done.topic,
			};
		},
	};
}

// Array.map used to hand validateSource the element index as its project (kept as-is; see T647
// receipt): index 0 skips the scope check, and a numeric index never equals a scope name, so later
// entries keep shared notes only.
function runSource(source: unknown, index: number) {
	const valid = validateSource(source);
	return valid && (index === 0 || canRead(valid.path, null)) ? valid : null;
}

export function topicRunHash(summary: unknown, sources: readonly unknown[] = []) {
	return digest(
		JSON.stringify({
			summary: text(summary, TOPIC_MEMORY_LIMITS.maxSummaryChars),
			sources: sources
				.map(runSource)
				.filter((source) => source !== null)
				.sort((a, b) => a.path.localeCompare(b.path) || a.hash.localeCompare(b.hash)),
		}),
	);
}

/** Topic state belongs to the composed owner's directory and exclusive-write queue. */
export function createTopicMemoryApi(
	runtime: Pick<KnowledgeRuntimeHost, "runRuntimeExclusive">,
	config: Pick<KnowledgeConfigApi, "knowledgeDirectory"> | undefined,
	storageFactory?: TopicMemoryStorageFactory,
) {
	const createTopicMemory = (options: TopicMemoryOptions = {}) =>
		createTopicMemoryWithHost(runtime, config, options, storageFactory);
	async function listTopics(options: TopicMemoryOptions & { query?: string } = {}) {
		return (await createTopicMemory(options).list(options.query || "")).topics;
	}

	async function readTopic(options: TopicMemoryOptions & { topic?: string; id?: string } = {}) {
		return (await createTopicMemory(options).get(options.topic || options.id || "")).matches;
	}

	async function updateTopic(
		options: TopicMemoryOptions & TopicUpdateInput & { expectedRevision?: number } = {},
	) {
		const { binding, project, directory, expectedRevision, ...input } = options;
		if (!safeInteger(expectedRevision)) throw new Error("expectedRevision is required");
		return createTopicMemory({ binding, project, directory }).update(input, expectedRevision);
	}

	async function archiveTopic(options: TopicMemoryOptions & { id?: string; expectedRevision?: number } = {}) {
		if (!safeInteger(options.expectedRevision)) throw new Error("expectedRevision is required");
		return createTopicMemory(options).archive(options.id, options.expectedRevision);
	}

	return { createTopicMemory, listTopics, readTopic, updateTopic, archiveTopic };
}

// pi-knowledge 0.2 compatibility. Remove once every native/Desktop consumer uses
// the same explicitly composed 0.3 runtime owner instead of module facades.
export const { createTopicMemory, listTopics, readTopic, updateTopic, archiveTopic } = createTopicMemoryApi(
	compatibilityKnowledgeRuntimeHost,
	{ knowledgeDirectory },
);
