import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { redactSecrets } from "@gyoungwe/node-runtime/scrub-secrets";
import { MEMORY_TYPES, type MemoryType } from "./entries.js";
import { atomicWrite } from "./files.js";
import type { MemoryLayer } from "./locations.js";

/** Hidden per-layer ledger of resolved proposal idempotency keys (ignored by `listMemoryDir`). */
export const RESOLVED_PROPOSALS_FILE = ".resolved-proposals.json";
const MAX_RESOLVED_RECORDS = 500;

export interface ResolvedProposalRecord {
	readonly key: string;
	readonly traceId: string;
	readonly layer: MemoryLayer;
	readonly file: string;
	readonly revisionId: number;
	readonly userAction: "accepted" | "edited";
	readonly resolvedAt: string;
}

const REFERENCE_HINT_RE =
	/(?:https?:\/\/|doi:\s*10\.|\b10\.\d{4,}\/\S+|\/(?:data|scratch|home|opt|srv|mnt)\/|\b(?:grch3[78]|hg(?:19|38)|mm10|mm39|conda|slurm|ssh|endpoint|cluster|database|server|portal)\b|参考基因组|数据库|服务器|路径|网址|链接|集群)/iu;
const FEEDBACK_HINT_RE =
	/(?:\b(?:always|never|prefer|avoid|concise|format|style|default|please\s+use|do\s+not|don't)\b|以后|总是|不要|默认|优先|风格|格式|用中文|用英文|表格|简洁)/iu;
const USER_HINT_RE =
	/(?:\b(?:i\s+am|i'm|my\s+role|i\s+work|i\s+usually)\b|我是|我在|我的研究|我的专业|我习惯)/iu;
const GLOBAL_LAYER_HINT_RE =
	/(?:\b(?:all\s+projects|every\s+project|globally|across\s+projects)\b|所有项目|全局|跨项目)/iu;
const PROJECT_LAYER_HINT_RE =
	/(?:\b(?:this\s+project|this\s+repo|this\s+repository|current\s+project)\b|本项目|当前项目|这个项目|这个仓库)/iu;

export function isMemoryType(value: unknown): value is MemoryType {
	return typeof value === "string" && (MEMORY_TYPES as readonly string[]).includes(value);
}

export function isMemoryLayer(value: unknown): value is MemoryLayer {
	return value === "project" || value === "global";
}

export function normalizeProposalText(text: string): string {
	return text.replaceAll(/\s+/gu, " ").trim();
}

export function inferSuggestedType(input: {
	readonly name: string;
	readonly body: string;
	readonly userQuote?: string;
}): MemoryType {
	const combined = `${input.name}\n${input.body}\n${input.userQuote ?? ""}`;
	if (REFERENCE_HINT_RE.test(combined)) return "reference";
	if (FEEDBACK_HINT_RE.test(combined)) return "feedback";
	if (USER_HINT_RE.test(combined)) return "user";
	return "project";
}

export function inferSuggestedLayer(
	type: MemoryType,
	input: { readonly name: string; readonly body: string },
): MemoryLayer {
	const combined = `${input.name}\n${input.body}`;
	if (GLOBAL_LAYER_HINT_RE.test(combined)) return "global";
	if (PROJECT_LAYER_HINT_RE.test(combined)) return "project";
	return type === "user" || type === "feedback" ? "global" : "project";
}

export function buildProposalResolutionKey(input: {
	readonly traceId?: string;
	readonly name: string;
	readonly body: string;
	readonly type?: MemoryType;
	readonly layer?: MemoryLayer | "discard";
}): string {
	const payload = JSON.stringify({
		v: 1,
		traceId: input.traceId?.trim() || null,
		type: input.type ?? null,
		layer: input.layer ?? null,
		name: normalizeProposalText(input.name).toLowerCase(),
		body: normalizeProposalText(input.body).toLowerCase(),
	});
	return `rk_${sha256Hex(payload).slice(0, 24)}`;
}

function isResolvedRecord(value: unknown): value is ResolvedProposalRecord {
	if (!value || typeof value !== "object") return false;
	const row = value as Partial<ResolvedProposalRecord>;
	return (
		typeof row.key === "string" &&
		row.key.length > 0 &&
		typeof row.traceId === "string" &&
		isMemoryLayer(row.layer) &&
		typeof row.file === "string" &&
		Number.isInteger(row.revisionId) &&
		(row.userAction === "accepted" || row.userAction === "edited")
	);
}

export function cleanObservationText(text: string): string {
	const stripped = text.replaceAll(/<private>[\s\S]*?(?:<\/private>|$)/giu, " ");
	return redactSecrets(stripped, undefined, "[redacted]", {
		highEntropy: false,
		keepPrefix: false,
	}).trim();
}

export interface ParsedProposalDraft {
	readonly suggestedTitle: string;
	readonly suggestedContent: string;
	readonly userQuote: string;
	readonly suggestedType: MemoryType;
	readonly suggestedLayer: MemoryLayer;
	readonly resolutionKey: string;
}

export function parseProposalDraft(text: string, userPrompt: string): ParsedProposalDraft | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{")) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return;
	}
	if (!parsed || typeof parsed !== "object") return;
	const record = parsed as Record<string, unknown>;
	if (
		typeof record.title !== "string" ||
		typeof record.body !== "string" ||
		typeof record.quote !== "string" ||
		record.basis !== "user-stated"
	) {
		return;
	}
	const suggestedTitle = cleanObservationText(record.title).replaceAll(/\s+/gu, " ");
	const suggestedContent = cleanObservationText(record.body);
	const userQuote = cleanObservationText(record.quote);
	if (!suggestedTitle || !suggestedContent || !userQuote) return;
	if (suggestedTitle.length > 160 || suggestedContent.length > 2000 || userQuote.length > 400) return;
	if (
		!normalizeProposalText(userPrompt).toLowerCase().includes(normalizeProposalText(userQuote).toLowerCase())
	) {
		return;
	}
	const suggestedType = isMemoryType(record.type)
		? record.type
		: inferSuggestedType({ name: suggestedTitle, body: suggestedContent, userQuote });
	const suggestedLayer = isMemoryLayer(record.layer)
		? record.layer
		: inferSuggestedLayer(suggestedType, { name: suggestedTitle, body: suggestedContent });
	const resolutionKey = buildProposalResolutionKey({
		name: suggestedTitle,
		body: suggestedContent,
		type: suggestedType,
		layer: suggestedLayer,
	});
	return { suggestedTitle, suggestedContent, userQuote, suggestedType, suggestedLayer, resolutionKey };
}

export function readResolvedProposalRecords(dir: string): ResolvedProposalRecord[] {
	const path = join(dir, RESOLVED_PROPOSALS_FILE);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(isResolvedRecord);
	} catch {
		return [];
	}
}

export function findResolvedProposalRecord(dir: string, key: string): ResolvedProposalRecord | undefined {
	return readResolvedProposalRecords(dir).find((row) => row.key === key);
}

export function recordResolvedProposal(dir: string, record: ResolvedProposalRecord): void {
	const existing = readResolvedProposalRecords(dir).filter((row) => row.key !== record.key);
	const next = [...existing, record].slice(-MAX_RESOLVED_RECORDS);
	atomicWrite(join(dir, RESOLVED_PROPOSALS_FILE), `${JSON.stringify(next, null, 2)}\n`);
}
