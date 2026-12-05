import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { ClaimSetComparison, KnowledgeClaim } from "./claim-conflicts.js";
import { canRead, validateNote } from "./files.js";

export const TOPIC_MEMORY_VERSION = 1;
export const TOPIC_MEMORY_LIMITS = Object.freeze({
	maxTopics: 64,
	maxSummaryChars: 4000,
	maxContextChars: 2400,
	maxEntities: 24,
	maxQuestions: 16,
	maxSources: 24,
	maxArtifacts: 12,
	maxHistory: 8,
	maxRecentRuns: 12,
	maxClaims: 64,
	maxConflicts: 32,
	maxFileBytes: 512 * 1024,
});

const TOPIC_STATUSES = ["active", "stale", "conflict-candidate", "archived"] as const;
const CLAIM_RELATIONS = ["observation", "interpretation", "hypothesis"] as const;
const CLAIM_DIRECTIONS = ["increase", "decrease", "affirmed", "negated", "unknown"] as const;
const CLAIM_CONDITIONS = ["organism", "tissue", "stage", "method", "endpoint", "unit"] as const;

export type TopicStatus = (typeof TOPIC_STATUSES)[number];
export interface TopicSource {
	path: string;
	hash: string;
}
export interface TopicClaim extends KnowledgeClaim {
	claim: string;
	subject: string;
	predicate: string;
	sourcePath: string;
	sourceHash: string;
	relation: (typeof CLAIM_RELATIONS)[number];
	location?: string;
	limitations?: string;
}
export interface TopicConflict {
	relation: string;
	confidence: string;
	reason: string;
	previousSourcePath: string;
	incomingSourcePath: string;
	detectedAt: string;
	comparisonVersion?: 2;
	previousSourceHash?: string;
	incomingSourceHash?: string;
	missingConditions?: unknown;
	differingConditions?: unknown;
}
export interface TopicRecord {
	id: string;
	title: string;
	aliases: string[];
	summary: string;
	entities: string[];
	unresolvedQuestions: string[];
	sources: TopicSource[];
	artifacts: string[];
	sessionId: string | null;
	status: TopicStatus;
	createdAt: string;
	updatedAt: string;
	lastRunHash: string | null;
	lastRunId: string | null;
	recentRuns: string[];
	proposalIds: string[];
	keyFindings: string[];
	claims: TopicClaim[];
	conflicts: TopicConflict[];
	history: { summary: string; updatedAt: string }[];
	vaultId: string;
	project: string;
}
/** Stored or tool-supplied topic JSON before normalizeTopic re-validates every field. */
interface TopicDraft {
	id?: unknown;
	title?: unknown;
	createdAt?: string;
	updatedAt?: string;
	lastRunHash?: string | null;
	[field: string]: unknown;
}

export const digest = (value: unknown) => createHash("sha256").update(String(value)).digest("hex");
export const text = (value: unknown, limit: number) =>
	String(value ?? "")
		.normalize("NFKC")
		.replaceAll(/[\u0000-\u001f\u007f]/g, " ")
		.trim()
		.slice(0, limit);
export const slug = (value: unknown) =>
	text(value, 160)
		.toLowerCase()
		.replaceAll(/[^a-z0-9\u0080-\uffff]+/g, "-")
		.replaceAll(/^-+|-+$/g, "")
		.slice(0, 96) || "topic";
export const safeInteger = (value: unknown): value is number => Number.isSafeInteger(value);
const isDigest = (value: string | null | undefined): value is string => /^[a-f0-9]{64}$/.test(value || "");
const isTopicStatus = (value: unknown): value is TopicStatus => TOPIC_STATUSES.some((item) => item === value);
const isRelation = (value: unknown): value is TopicClaim["relation"] =>
	CLAIM_RELATIONS.some((item) => item === value);
const isDirection = (value: unknown): value is (typeof CLAIM_DIRECTIONS)[number] =>
	CLAIM_DIRECTIONS.some((item) => item === value);
const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);
const textList = (value: unknown, limit: number) =>
	(Array.isArray(value) ? value : []).map((x) => text(x, limit)).filter(Boolean);

export function validateSource(source: unknown, project: string | null = null): TopicSource | null {
	if (!source || typeof source !== "object") return null;
	// Untrusted stored or tool JSON: each field is checked below.
	const raw = source as { path?: unknown; hash?: string };
	if (
		typeof raw.path !== "string" ||
		isAbsolute(raw.path) ||
		raw.path.includes("\\") ||
		raw.path.split("/").includes("..") ||
		!/^[^\0]+\.md$/.test(raw.path) ||
		raw.path.length > 240 ||
		/(?:^|\/)(?:Runs|Explainers)\//i.test(raw.path) ||
		!isDigest(raw.hash)
	)
		return null;
	try {
		validateNote(raw.path);
	} catch {
		return null;
	}
	if (project && !canRead(raw.path, project)) return null;
	return { path: raw.path, hash: raw.hash };
}

function topicSources(value: unknown, project: string) {
	if (!Array.isArray(value)) return [];
	if (value.some((source) => !validateSource(source, project)))
		throw new Error("Invalid or out-of-scope topic source");
	return value
		.map((source) => validateSource(source, project))
		.filter((source) => source !== null)
		.slice(0, TOPIC_MEMORY_LIMITS.maxSources);
}

export function normalizeTopic(input: unknown, vaultId: string, project: string): TopicRecord {
	if (!input || typeof input !== "object") throw new Error("Invalid topic record");
	// Untrusted stored or tool JSON: every field is re-normalized below.
	const topic = input as TopicDraft;
	if (typeof topic.id !== "string") throw new Error("Invalid topic record");
	const sources = topicSources(topic.sources, project);
	const id = text(topic.id, 120);
	if (!/^[a-z0-9][a-z0-9_-]{0,95}$/i.test(id)) throw new Error("Invalid topic id");
	return {
		id,
		title: text(topic.title || topic.id, 180),
		aliases: [...new Set(textList(topic.aliases, 120))].slice(0, 12),
		summary: text(topic.summary, TOPIC_MEMORY_LIMITS.maxSummaryChars),
		entities: [...new Set(textList(topic.entities, 100))].slice(0, TOPIC_MEMORY_LIMITS.maxEntities),
		unresolvedQuestions: [...new Set(textList(topic.unresolvedQuestions, 240))].slice(
			0,
			TOPIC_MEMORY_LIMITS.maxQuestions,
		),
		sources,
		artifacts: [...new Set(textList(topic.artifacts, 240))].slice(0, TOPIC_MEMORY_LIMITS.maxArtifacts),
		sessionId: topic.sessionId ? text(topic.sessionId, 160) : null,
		status: isTopicStatus(topic.status) ? topic.status : "active",
		createdAt: topic.createdAt || new Date().toISOString(),
		updatedAt: topic.updatedAt || new Date().toISOString(),
		lastRunHash: isDigest(topic.lastRunHash) ? topic.lastRunHash : null,
		lastRunId: topic.lastRunId ? text(topic.lastRunId, 200) : null,
		recentRuns: Array.isArray(topic.recentRuns)
			? topic.recentRuns.filter((x) => /^[a-f0-9]{64}$/.test(x)).slice(-TOPIC_MEMORY_LIMITS.maxRecentRuns)
			: [],
		proposalIds: [...new Set(textList(topic.proposalIds, 120))].slice(0, 12),
		keyFindings: Array.isArray(topic.keyFindings)
			? topic.keyFindings
					.map((x) => text(x, 300))
					.filter(Boolean)
					.slice(0, 16)
			: [],
		claims: Array.isArray(topic.claims)
			? topic.claims
					.map((claim) => normalizeClaim(claim, project))
					.filter((claim) => claim !== null)
					.slice(-TOPIC_MEMORY_LIMITS.maxClaims)
			: [],
		conflicts: Array.isArray(topic.conflicts)
			? topic.conflicts
					.map((conflict) => normalizeConflict(conflict, project))
					.filter((conflict) => conflict !== null)
					.slice(-TOPIC_MEMORY_LIMITS.maxConflicts)
			: [],
		history: Array.isArray(topic.history)
			? topic.history
					.slice(-TOPIC_MEMORY_LIMITS.maxHistory)
					.map((entry) => ({
						summary: text(entry?.summary, 800),
						updatedAt: text(entry?.updatedAt, 40),
					}))
					.filter((entry) => entry.summary)
			: [],
		vaultId,
		project,
	};
}

export function normalizeClaim(input: unknown, project: string): TopicClaim | null {
	if (!input || typeof input !== "object") return null;
	// Untrusted stored or tool JSON: every field is re-normalized below.
	const claim = input as Record<string, unknown>;
	const sourcePath = text(claim.sourcePath || claim.source_path, 240);
	const sourceHash = text(claim.sourceHash || claim.source_hash, 64);
	if (
		!sourcePath ||
		!/^[a-f0-9]{64}$/.test(sourceHash) ||
		!validateSource({ path: sourcePath, hash: sourceHash }, project)
	)
		return null;
	const relation = isRelation(claim.relation) ? claim.relation : "observation";
	const value = text(claim.value, 600);
	const statement = text(claim.claim, 1200);
	if (!statement || !text(claim.subject, 180) || !text(claim.predicate, 180)) return null;
	return {
		claim: statement,
		subject: text(claim.subject, 180),
		predicate: text(claim.predicate, 180),
		...(value ? { value } : {}),
		...CLAIM_CONDITIONS.reduce<Record<string, string>>((result, key) => {
			const value = text(claim[key], 180);
			if (value) result[key] = value;
			return result;
		}, {}),
		...(claim.direction !== undefined
			? { direction: isDirection(claim.direction) ? claim.direction : "unknown" }
			: {}),
		...(isFiniteNumber(claim.effect) ? { effect: claim.effect } : {}),
		sourcePath,
		sourceHash,
		...(claim.location ? { location: text(claim.location, 120) } : {}),
		...(claim.limitations ? { limitations: text(claim.limitations, 4000) } : {}),
		relation,
	};
}

function validateConflictPath(path: string, project: string) {
	if (
		typeof path !== "string" ||
		!path ||
		isAbsolute(path) ||
		path.includes("\\") ||
		path.split("/").includes("..") ||
		/(?:^|\/)(?:Runs|Explainers)\//i.test(path)
	)
		return false;
	try {
		validateNote(path);
	} catch {
		return false;
	}
	return canRead(path, project);
}

export function normalizeConflict(input: unknown, project: string): TopicConflict | null {
	if (!input || typeof input !== "object") return null;
	// Untrusted stored or tool JSON: every field is re-normalized below.
	const conflict = input as Record<string, unknown>;
	const result: TopicConflict = {
		relation: text(conflict.relation, 40),
		confidence: text(conflict.confidence, 20),
		reason: text(conflict.reason, 600),
		previousSourcePath: text(conflict.previousSourcePath, 240),
		incomingSourcePath: text(conflict.incomingSourcePath, 240),
		detectedAt: text(conflict.detectedAt, 40),
		...(conflict.comparisonVersion === 2
			? {
					comparisonVersion: 2,
					previousSourceHash: text(conflict.previousSourceHash, 64),
					incomingSourceHash: text(conflict.incomingSourceHash, 64),
					missingConditions: conflict.missingConditions,
					differingConditions: conflict.differingConditions,
				}
			: {}),
	};
	if (!["contradicts", "supports", "refines", "supersedes", "unresolved"].includes(result.relation))
		return null;
	if (
		!result.reason ||
		!validateConflictPath(result.previousSourcePath, project) ||
		!validateConflictPath(result.incomingSourcePath, project)
	)
		return null;
	return result;
}

/** The stored conflict record for one claim comparison; normalizeConflict re-validates it. */
export const conflictRecord = (comparison: ClaimSetComparison) => ({
	comparisonVersion: 2,
	previousSourceHash: comparison.previous.sourceHash,
	incomingSourceHash: comparison.incoming.sourceHash,
	missingConditions: comparison.missingConditions,
	differingConditions: comparison.differingConditions,
	relation: comparison.relation,
	confidence: comparison.confidence,
	reason: comparison.reason,
	previousSourcePath: comparison.previous.sourcePath,
	incomingSourcePath: comparison.incoming.sourcePath,
	detectedAt: new Date().toISOString(),
});
