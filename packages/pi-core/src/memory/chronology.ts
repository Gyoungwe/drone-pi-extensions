/**
 * Strict memory chronology rules (I627-M2):
 * - Distinguish `sentAt` (original message time with explicit timezone), `eventOrDueDate`,
 *   `completedAt`, `savedAt`, and optional `expiresAt` (for temporary memories).
 * - Iron law 1 ("Promise != Completion"): plans, intentions, and commitments never set `completedAt`.
 * - Iron law 2 ("Importing old notes != Just happened"): newer `savedAt` never overwrites an
 *   existing original `sentAt`; merges keep the earliest valid `sentAt` verbatim (year + timezone).
 */

export interface MemoryChronology {
	sentAt?: string;
	eventOrDueDate?: string;
	completedAt?: string;
	savedAt?: string;
	expiresAt?: string;
}

/** ISO-8601 timestamp with an explicit timezone offset (`Z` or `±HH:MM`). */
const ISO_TZ_RE =
	/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

/** ISO-8601 calendar date (`YYYY-MM-DD`). */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;

const PROMISE_HINT_RE =
	/(?:\b(?:will|shall|gonna|about\s+to|[\p{L}]+['’]ll|plan(?:s|ned|ning)?\s+to|going\s+to|promise(?:s|d)?\s+to|intend(?:s|ed|ing)?\s+to|todo|to-do|scheduled\s+to|aim(?:s|ed|ing)?\s+to|expect(?:s|ed|ing)?\s+to|hope(?:s|d)?\s+to|want(?:s|ed)?\s+to|need(?:s|ed)?\s+to|would\s+like\s+to|must|should|have\s+to|has\s+to|ought\s+to|supposed\s+to)\b|计划|打算|准备|承诺|将要|预计|待完成|待办|准备去|将会|答应|争取|力争|希望|想要|需要|必须|应该)/iu;

const COMPLETION_EVIDENCE_RE =
	/(?:\b(?:completed|finished|done|merged|shipped|submitted|resolved|delivered|closed|published)\b|已完成|完成了|已提交|已合并|已解决|已交付|已发布|搞定了)/iu;

const NEGATED_COMPLETION_RE =
	/(?:\b(?:(?:not|never)\s+(?:yet\s+)?(?:been\s+)?(?:completed|finished|done|merged|shipped|submitted|resolved|delivered|closed|published)|(?:haven't|hasn't|hadn't|isn't|aren't|wasn't|weren't|didn't|won't|wouldn't|cannot|can't)\s+(?:yet\s+)?(?:been\s+)?(?:completed|finished|done|merged|shipped|submitted|resolved|delivered|closed|published|complete|finish|merge|ship|submit|resolve|deliver|close|publish)|unfinished|incomplete|pending)\b|尚未(?:完成|提交|合并|解决|交付|发布|搞定)|还(?:没|没有|未)(?:完成|提交|合并|解决|交付|发布|搞定)|未(?:能)?(?:完成|提交|合并|解决|交付|发布|搞定)|没有(?:完成|提交|合并|解决|交付|发布|搞定))/iu;

const ABBREVIATION_DOT_RE = /\b(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|prof|fig|al)\./giu;
const INTERNAL_DOT_RE = /(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu;
const CLAUSE_SPLIT_RE = /[.;!?\n；。！？]+/u;

/** Prompt directive shared by extraction and observation pipelines. */
export const CHRONOLOGY_EXTRACTION_RULES = [
	"Chronology iron laws:",
	"(1) Promise != Completion (承诺 ≠ 完成): plans, intentions, or commitments must NEVER set `completedAt`; only record `completedAt` when explicit completion evidence is present.",
	"(2) Importing old notes != Just happened (导入旧笔记 ≠ 刚发生): preserve the original `sentAt` (with explicit timezone offset) and NEVER overwrite `sentAt` with `savedAt`.",
	"(3) Keep `sentAt`, `eventOrDueDate`, `completedAt`, and `savedAt` strictly separate.",
].join(" ");

function isValidCalendarDate(datePart: string): boolean {
	const [y, m, d] = datePart.split("-").map(Number);
	if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
	const dt = new Date(Date.UTC(y, m - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** True iff `value` is a valid ISO-8601 timestamp carrying an explicit timezone offset (`Z` or `±HH:MM`). */
export function isIsoTimestampWithTimezone(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	if (!ISO_TZ_RE.test(trimmed)) return false;
	if (!isValidCalendarDate(trimmed.slice(0, 10))) return false;
	return Number.isFinite(Date.parse(trimmed));
}

/** True iff `value` is either a valid `YYYY-MM-DD` date or a valid ISO timestamp with timezone. */
export function isIsoDateOrTimestamp(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	if (ISO_DATE_RE.test(trimmed)) return isValidCalendarDate(trimmed);
	return isIsoTimestampWithTimezone(trimmed);
}

/** Parse a valid ISO date or timestamp into UTC milliseconds (`NaN` when invalid). */
export function parseChronologyEpoch(value: string | undefined): number {
	if (!value) return Number.NaN;
	const trimmed = value.trim();
	if (ISO_DATE_RE.test(trimmed)) {
		return isValidCalendarDate(trimmed) ? Date.parse(`${trimmed}T00:00:00Z`) : Number.NaN;
	}
	return isIsoTimestampWithTimezone(trimmed) ? Date.parse(trimmed) : Number.NaN;
}

function hasStandaloneCompletionClause(text: string): boolean {
	const masked = text.replaceAll(ABBREVIATION_DOT_RE, "ABBR").replaceAll(INTERNAL_DOT_RE, "_DOT_");
	const clauses = masked
		.split(CLAUSE_SPLIT_RE)
		.map((c) => c.trim())
		.filter(Boolean);
	if (clauses.some((clause) => NEGATED_COMPLETION_RE.test(clause))) return false;
	return clauses.some((clause) => !PROMISE_HINT_RE.test(clause) && COMPLETION_EVIDENCE_RE.test(clause));
}

/** True when `text` expresses a promise/plan or negated completion without standalone completion evidence. */
export function isPromiseWithoutCompletion(text: string): boolean {
	if (!text.trim()) return false;
	if (NEGATED_COMPLETION_RE.test(text)) return true;
	return PROMISE_HINT_RE.test(text) && !hasStandaloneCompletionClause(text);
}

/** True when `text` contains explicit, non-negated, non-prospective completion evidence. */
export function hasExplicitCompletionEvidence(text: string): boolean {
	if (!text.trim()) return false;
	return hasStandaloneCompletionClause(text);
}

/**
 * Enforce "Promise != Completion": return a valid `completedAt` ONLY when explicitly confirmed or
 * supported by explicit completion evidence in `evidenceText`.
 */
export function guardCompletedAt(
	candidateCompletedAt: string | null | undefined,
	evidenceText: string,
	completionConfirmed = false,
): string | undefined {
	if (!isIsoDateOrTimestamp(candidateCompletedAt)) return undefined;
	const normalized = candidateCompletedAt.trim();
	if (completionConfirmed) return normalized;
	if (isPromiseWithoutCompletion(evidenceText)) return undefined;
	return hasExplicitCompletionEvidence(evidenceText) ? normalized : undefined;
}

/**
 * Pick the earliest valid `sentAt` (with explicit timezone) and preserve its exact original string
 * (year + timezone offset verbatim).
 */
export function earliestValidSentAt(candidates: readonly (string | null | undefined)[]): string | undefined {
	let best: string | undefined;
	let bestMs = Number.POSITIVE_INFINITY;
	for (const raw of candidates) {
		if (!isIsoTimestampWithTimezone(raw)) continue;
		const trimmed = raw.trim();
		const ms = Date.parse(trimmed);
		if (ms < bestMs) {
			bestMs = ms;
			best = trimmed;
		}
	}
	return best;
}

function latestValidTimestamp(candidates: readonly (string | null | undefined)[]): string | undefined {
	let best: string | undefined;
	let bestMs = Number.NEGATIVE_INFINITY;
	for (const raw of candidates) {
		if (!isIsoTimestampWithTimezone(raw)) continue;
		const trimmed = raw.trim();
		const ms = Date.parse(trimmed);
		if (ms > bestMs) {
			bestMs = ms;
			best = trimmed;
		}
	}
	return best;
}

/** Validate and normalize chronology fields, omitting empty or invalid values. */
export function normalizeChronology(raw: Partial<MemoryChronology> | undefined): MemoryChronology {
	if (!raw) return {};
	const out: MemoryChronology = {};
	if (isIsoTimestampWithTimezone(raw.sentAt)) out.sentAt = raw.sentAt.trim();
	if (isIsoDateOrTimestamp(raw.eventOrDueDate)) out.eventOrDueDate = raw.eventOrDueDate.trim();
	if (isIsoDateOrTimestamp(raw.completedAt)) out.completedAt = raw.completedAt.trim();
	if (isIsoTimestampWithTimezone(raw.savedAt)) out.savedAt = raw.savedAt.trim();
	if (isIsoDateOrTimestamp(raw.expiresAt)) out.expiresAt = raw.expiresAt.trim();
	return out;
}

/** Parse chronology metadata from Markdown frontmatter fields (supports camelCase and snake_case). */
export function parseChronologyFields(fields: Readonly<Record<string, string>>): MemoryChronology {
	return normalizeChronology({
		sentAt: fields.sentAt ?? fields.sent_at,
		eventOrDueDate: fields.eventOrDueDate ?? fields.event_or_due_date,
		completedAt: fields.completedAt ?? fields.completed_at,
		savedAt: fields.savedAt ?? fields.saved_at,
		expiresAt: fields.expiresAt ?? fields.expires_at,
	});
}

/** Serialize chronology metadata as frontmatter lines; returns `[]` when no chronology fields exist. */
export function serializeChronologyLines(chronology: Partial<MemoryChronology> | undefined): string[] {
	const norm = normalizeChronology(chronology);
	const lines: string[] = [];
	if (norm.sentAt) lines.push(`sentAt: ${norm.sentAt}\n`);
	if (norm.eventOrDueDate) lines.push(`eventOrDueDate: ${norm.eventOrDueDate}\n`);
	if (norm.completedAt) lines.push(`completedAt: ${norm.completedAt}\n`);
	if (norm.savedAt) lines.push(`savedAt: ${norm.savedAt}\n`);
	if (norm.expiresAt) lines.push(`expiresAt: ${norm.expiresAt}\n`);
	return lines;
}

export interface MergeChronologyOptions {
	readonly savedAt?: string;
	readonly evidenceText?: string;
	readonly completionConfirmed?: boolean;
}

/**
 * Merge chronology from an existing entry and incoming update/duplicate.
 * - `sentAt`: strictly keeps the earliest valid original `sentAt`; NEVER overwritten by `savedAt`.
 * - `completedAt`: preserves existing valid `completedAt`, or accepts incoming only when completion
 *   evidence passes `guardCompletedAt`.
 * - `expiresAt`: if either side is permanent (no `expiresAt`), merged result stays permanent.
 */
export function mergeChronology(
	base: Partial<MemoryChronology> | undefined,
	incoming: Partial<MemoryChronology> | undefined,
	options: MergeChronologyOptions = {},
): MemoryChronology {
	const b = normalizeChronology(base);
	const inc = normalizeChronology(incoming);
	const sentAt = earliestValidSentAt([b.sentAt, inc.sentAt]);
	const savedAt = latestValidTimestamp([b.savedAt, inc.savedAt, options.savedAt]);
	const eventOrDueDate = inc.eventOrDueDate ?? b.eventOrDueDate;
	const incomingCompleted = inc.completedAt
		? guardCompletedAt(inc.completedAt, options.evidenceText ?? "", options.completionConfirmed === true)
		: undefined;
	const completedAt = b.completedAt ?? incomingCompleted;
	const expiresAt = resolveMergedExpiresAt(b, inc, base !== undefined, incoming !== undefined);
	return {
		...(sentAt ? { sentAt } : {}),
		...(eventOrDueDate ? { eventOrDueDate } : {}),
		...(completedAt ? { completedAt } : {}),
		...(savedAt ? { savedAt } : {}),
		...(expiresAt ? { expiresAt } : {}),
	};
}

function resolveMergedExpiresAt(
	base: MemoryChronology,
	incoming: MemoryChronology,
	hasBase: boolean,
	hasIncoming: boolean,
): string | undefined {
	if (!base.expiresAt || !incoming.expiresAt) {
		if (base.expiresAt && !hasIncoming) return base.expiresAt;
		if (incoming.expiresAt && !hasBase) return incoming.expiresAt;
		return undefined;
	}
	const baseMs = parseChronologyEpoch(base.expiresAt);
	const incMs = parseChronologyEpoch(incoming.expiresAt);
	return incMs >= baseMs ? incoming.expiresAt : base.expiresAt;
}

/** Merge chronology across a cluster of entries, preserving earliest `sentAt` and permanent status. */
export function mergeChronologyMany(
	entries: readonly Partial<MemoryChronology>[],
	options: MergeChronologyOptions = {},
): MemoryChronology {
	const normalized = entries.map(normalizeChronology);
	const sentAt = earliestValidSentAt(normalized.map((e) => e.sentAt));
	const savedAt = latestValidTimestamp([...normalized.map((e) => e.savedAt), options.savedAt]);
	const eventOrDueDate = normalized.find((e) => e.eventOrDueDate)?.eventOrDueDate;
	const completedAt = normalized.find((e) => e.completedAt)?.completedAt;
	const allTemporary = normalized.length > 0 && normalized.every((e) => Boolean(e.expiresAt));
	let expiresAt: string | undefined;
	if (allTemporary) {
		let maxMs = Number.NEGATIVE_INFINITY;
		for (const item of normalized) {
			const ms = parseChronologyEpoch(item.expiresAt);
			if (ms > maxMs) {
				maxMs = ms;
				expiresAt = item.expiresAt;
			}
		}
	}
	return {
		...(sentAt ? { sentAt } : {}),
		...(eventOrDueDate ? { eventOrDueDate } : {}),
		...(completedAt ? { completedAt } : {}),
		...(savedAt ? { savedAt } : {}),
		...(expiresAt ? { expiresAt } : {}),
	};
}

/** True ONLY when `expiresAt` is explicitly set and valid, and `expiresAt <= nowMs`. */
export function isExpiredMemory(
	chronology: Pick<MemoryChronology, "expiresAt"> | undefined,
	nowMs = Date.now(),
): boolean {
	if (!chronology?.expiresAt) return false;
	const expMs = parseChronologyEpoch(chronology.expiresAt);
	return Number.isFinite(expMs) && expMs <= nowMs;
}
