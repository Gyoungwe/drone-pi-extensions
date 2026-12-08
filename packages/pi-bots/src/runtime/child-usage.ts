import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface ChildUsageRecord {
	provider: string;
	model: string;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens: number;
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	};
}

function isFiniteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function sanitizeUsageRecord(record: ChildUsageRecord | undefined): ChildUsageRecord | undefined {
	if (!record || typeof record !== "object") return undefined;
	const provider = typeof record.provider === "string" ? record.provider.trim() : "";
	const model = typeof record.model === "string" ? record.model.trim() : "";
	const usage = record.usage;
	const cost = usage?.cost;
	if (!provider || !model || !usage || !cost) return undefined;
	if (
		!isFiniteNonNegative(usage.input) ||
		!isFiniteNonNegative(usage.output) ||
		!isFiniteNonNegative(usage.cacheRead) ||
		!isFiniteNonNegative(usage.cacheWrite) ||
		!isFiniteNonNegative(usage.totalTokens) ||
		!isFiniteNonNegative(cost.input) ||
		!isFiniteNonNegative(cost.output) ||
		!isFiniteNonNegative(cost.cacheRead) ||
		!isFiniteNonNegative(cost.cacheWrite) ||
		!isFiniteNonNegative(cost.total)
	) {
		return undefined;
	}
	if (usage.totalTokens <= 0 && cost.total <= 0) return undefined;
	return {
		provider,
		model,
		usage: {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
			totalTokens: usage.totalTokens,
			cost: {
				input: cost.input,
				output: cost.output,
				cacheRead: cost.cacheRead,
				cacheWrite: cost.cacheWrite,
				total: cost.total,
			},
		},
	};
}

export function forwardChildUsageToParent(
	pi: ExtensionAPI,
	childHandle: { getUsageRecord?: () => ChildUsageRecord | undefined },
	targetBotId: string,
): void {
	const appendUsage = (pi as { appendUsage?: (entry: Record<string, unknown>) => void }).appendUsage;
	if (typeof appendUsage !== "function") return;
	try {
		const record = sanitizeUsageRecord(childHandle.getUsageRecord?.());
		if (!record) return;
		const note = typeof targetBotId === "string" ? targetBotId.trim() : "";
		appendUsage.call(pi, {
			kind: "subagent",
			provider: record.provider,
			model: record.model,
			usage: record.usage,
			...(note ? { note } : {}),
		});
	} catch {
		// Best-effort forwarding for Pi 1.8.0+; never interrupt child outcome finalization.
	}
}

export function buildNativeUsageRecord(session: {
	model?: { provider: string; id: string };
	getSessionStats: () => {
		tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
		cost: number;
	};
}): ChildUsageRecord | undefined {
	const model = session.model;
	if (!model) return undefined;
	const stats = session.getSessionStats();
	return sanitizeUsageRecord({
		provider: model.provider,
		model: model.id,
		usage: {
			input: stats.tokens.input,
			output: stats.tokens.output,
			cacheRead: stats.tokens.cacheRead,
			cacheWrite: stats.tokens.cacheWrite,
			totalTokens: stats.tokens.total,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: stats.cost },
		},
	});
}
