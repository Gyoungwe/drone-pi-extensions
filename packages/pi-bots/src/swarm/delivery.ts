import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import type { TicketKind, TicketStatus } from "./ticket-schema.js";

export const MAX_DELTA_DELIVERY_CHARS = 2000;
export const CACHE_WINDOW_MS = 5 * 60 * 1000;

const TRUNCATION_HINT = "\n... [truncated; query plan-db for full ticket details]";

export interface TicketDeltaItem {
	readonly ticketId: string;
	readonly kind: TicketKind;
	readonly fromStatus?: TicketStatus;
	readonly toStatus: TicketStatus;
	readonly reworkRound?: number;
	readonly artifactCount?: number;
	readonly tainted?: boolean;
	readonly summary?: string;
}

export interface BuildDeltaOptions {
	readonly maxChars?: number;
	readonly batchId?: string;
}

export interface FollowUpDeliveryPayload {
	readonly role: "user";
	readonly deliveryMode: "followUp";
	readonly content: string;
	readonly expandPromptTemplates: false;
	readonly mutateSystemPrompt: false;
	readonly mutateTools: false;
	readonly planId: string;
	readonly batchId: string;
	readonly itemCount: number;
	readonly truncated: boolean;
	readonly payloadDigest: string;
}

export interface DeliveryTelemetryInput {
	readonly batchId: string;
	readonly planId: string;
	readonly sentAtMs: number;
	readonly charLength: number;
	readonly itemCount: number;
	readonly truncated: boolean;
	readonly cacheReadInputTokens: number;
	readonly cacheWriteInputTokens?: number;
	readonly systemPromptHash?: string;
	readonly toolsHash?: string;
}

export interface DeliveryTelemetryEntry {
	readonly batchId: string;
	readonly planId: string;
	readonly sentAtMs: number;
	readonly charLength: number;
	readonly itemCount: number;
	readonly truncated: boolean;
	readonly cacheReadInputTokens: number;
	readonly cacheWriteInputTokens: number;
	readonly withinCacheWindow: boolean;
	readonly systemPromptHash?: string;
	readonly toolsHash?: string;
}

export interface DeliveryTelemetrySummary {
	readonly batchCount: number;
	readonly totalCacheReadInputTokens: number;
	readonly totalCacheWriteInputTokens: number;
	readonly totalChars: number;
	readonly truncatedCount: number;
	readonly prefixStable: boolean;
	readonly entries: readonly DeliveryTelemetryEntry[];
}

function sanitizeInline(text: string): string {
	return text.replaceAll(/\s+/g, " ").trim();
}

function formatDeltaLine(item: TicketDeltaItem): string {
	const transition = item.fromStatus ? `${item.fromStatus}->${item.toStatus}` : item.toStatus;
	const meta: string[] = [];
	if (item.reworkRound && item.reworkRound > 0) meta.push(`rework=${item.reworkRound}`);
	if (item.artifactCount && item.artifactCount > 0) meta.push(`artifacts=${item.artifactCount}`);
	if (item.tainted) meta.push("tainted=true");
	const metaPart = meta.length > 0 ? ` [${meta.join(", ")}]` : "";
	const summaryPart = item.summary ? `: ${sanitizeInline(item.summary)}` : "";
	return `- ${item.ticketId} (${item.kind}) ${transition}${metaPart}${summaryPart}`;
}

export function buildDeltaFollowUpPayload(
	planId: string,
	deltas: readonly TicketDeltaItem[],
	options: BuildDeltaOptions = {},
): FollowUpDeliveryPayload {
	if (!planId.trim()) throw new Error("planId is required to build a delta followUp payload");
	const requestedMax =
		typeof options.maxChars === "number" && Number.isFinite(options.maxChars)
			? options.maxChars
			: MAX_DELTA_DELIVERY_CHARS;
	const limit = Math.max(TRUNCATION_HINT.length + 32, Math.min(requestedMax, MAX_DELTA_DELIVERY_CHARS));
	const header = `[swarm-delta plan=${planId} count=${deltas.length}]`;
	const lines = [header, ...deltas.map(formatDeltaLine)];
	const fullText = lines.join("\n");
	let content = fullText;
	let truncated = false;
	if (fullText.length > limit) {
		truncated = true;
		const budget = Math.max(0, limit - TRUNCATION_HINT.length);
		content = `${fullText.slice(0, budget).trimEnd()}${TRUNCATION_HINT}`;
	}
	const payloadDigest = sha256Hex(content);
	const batchId = options.batchId?.trim() || `delta-${payloadDigest.slice(0, 12)}`;
	return {
		role: "user",
		deliveryMode: "followUp",
		content,
		expandPromptTemplates: false,
		mutateSystemPrompt: false,
		mutateTools: false,
		planId,
		batchId,
		itemCount: deltas.length,
		truncated,
		payloadDigest,
	};
}

export function isPrefixStable(hashes: readonly (string | undefined)[]): boolean {
	const defined = hashes.filter((value): value is string => typeof value === "string" && value.length > 0);
	if (defined.length <= 1) return true;
	const first = defined[0];
	return defined.every((value) => value === first);
}

export class DeliveryTelemetry {
	readonly #entries: DeliveryTelemetryEntry[] = [];

	record(input: DeliveryTelemetryInput): DeliveryTelemetryEntry {
		const prev = this.#entries.at(-1);
		const withinCacheWindow =
			prev !== undefined &&
			input.sentAtMs >= prev.sentAtMs &&
			input.sentAtMs - prev.sentAtMs <= CACHE_WINDOW_MS;
		const entry: DeliveryTelemetryEntry = {
			batchId: input.batchId,
			planId: input.planId,
			sentAtMs: input.sentAtMs,
			charLength: input.charLength,
			itemCount: input.itemCount,
			truncated: input.truncated,
			cacheReadInputTokens: Math.max(0, input.cacheReadInputTokens),
			cacheWriteInputTokens: Math.max(0, input.cacheWriteInputTokens ?? 0),
			withinCacheWindow,
			systemPromptHash: input.systemPromptHash,
			toolsHash: input.toolsHash,
		};
		this.#entries.push(entry);
		return entry;
	}

	summary(): DeliveryTelemetrySummary {
		let totalCacheReadInputTokens = 0;
		let totalCacheWriteInputTokens = 0;
		let totalChars = 0;
		let truncatedCount = 0;
		for (const entry of this.#entries) {
			totalCacheReadInputTokens += entry.cacheReadInputTokens;
			totalCacheWriteInputTokens += entry.cacheWriteInputTokens;
			totalChars += entry.charLength;
			if (entry.truncated) truncatedCount += 1;
		}
		const prefixStable =
			isPrefixStable(this.#entries.map((e) => e.systemPromptHash)) &&
			isPrefixStable(this.#entries.map((e) => e.toolsHash));
		return {
			batchCount: this.#entries.length,
			totalCacheReadInputTokens,
			totalCacheWriteInputTokens,
			totalChars,
			truncatedCount,
			prefixStable,
			entries: [...this.#entries],
		};
	}
}
