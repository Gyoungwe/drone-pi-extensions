import { homedir } from "node:os";
import { redactSecrets } from "@gyoungwe/node-runtime/scrub-secrets";
import { isSensitivePath } from "@gyoungwe/node-runtime/sensitive-path";
import { CONTROL_CHAR_ALLOW_TAB_NEWLINE_RE, hasControlChar } from "@gyoungwe/node-runtime/text-safety";
import type { HandoffArtifact, HandoffOutcome, HandoffVerdict } from "./types-receipt.js";

export type BotMessageKind = "handoff" | "question" | "reply" | "status" | "done";

export type TrustTier = "internal" | "curated_api" | "untrusted";

export const CURATED_API_TOOL_NAMES: ReadonlySet<string> = new Set([
	"bio_db",
	"omics_fetch",
	"literature_search",
	"citation_verify",
]);

export const UNTRUSTED_DATA_START = "[UNTRUSTED_CHILD_DATA_START]";
export const UNTRUSTED_DATA_END = "[UNTRUSTED_CHILD_DATA_END]";
export const UNTRUSTED_CHILD_DATA_START = UNTRUSTED_DATA_START;
export const UNTRUSTED_CHILD_DATA_END = UNTRUSTED_DATA_END;

export interface Provenance {
	trustTier?: TrustTier;
	tainted?: boolean;
	taintSources?: readonly string[];
}

function parseTrustTier(value: unknown): TrustTier | undefined {
	if (value === "internal" || value === "curated_api" || value === "untrusted") return value;
	return undefined;
}

export function isCuratedApiSource(source: string): boolean {
	const normalized = source
		.trim()
		.toLowerCase()
		.replace(/^tool:/u, "");
	return CURATED_API_TOOL_NAMES.has(normalized);
}

/**
 * Resolve effective CaMeL trust tier with strict fail-closed monotonicity (aligned with Drone/contracts):
 * - Explicit `untrusted` or any non-allowlisted source always yields `untrusted`.
 * - Non-empty sources that are ALL allowlisted curated APIs yield `curated_api`.
 * - Empty sources with explicit `curated_api` yield `curated_api`; with `tainted: true` only, fail-closed `untrusted`.
 */
export function resolveTrustTier(provenance?: Provenance): TrustTier {
	if (!provenance) return "internal";
	const explicit = parseTrustTier(provenance.trustTier);
	if (explicit === "untrusted") return "untrusted";
	const sources = Array.isArray(provenance.taintSources)
		? provenance.taintSources.filter(
				(item): item is string => typeof item === "string" && item.trim().length > 0,
			)
		: [];
	if (sources.length > 0) {
		return sources.every(isCuratedApiSource) ? "curated_api" : "untrusted";
	}
	if (explicit === "curated_api") return "curated_api";
	return provenance.tainted === true ? "untrusted" : "internal";
}

export function mergeTaint(...inputs: (Provenance | undefined)[]): Provenance {
	const taintSources = [
		...new Set(inputs.flatMap((input) => (Array.isArray(input?.taintSources) ? input.taintSources : []))),
	];
	const hasTier = inputs.some((input) => input?.trustTier !== undefined);
	const isUntrusted = inputs.some((input) => resolveTrustTier(input) === "untrusted");
	if (isUntrusted) {
		const needsExplicitUntrusted =
			hasTier || resolveTrustTier({ tainted: true, taintSources }) !== "untrusted";
		return {
			...(needsExplicitUntrusted ? { trustTier: "untrusted" as const } : {}),
			tainted: true,
			taintSources,
		};
	}
	const isCurated = inputs.some((input) => resolveTrustTier(input) === "curated_api");
	if (isCurated) {
		return { trustTier: "curated_api" as const, taintSources };
	}
	return {};
}

const UNTRUSTED_TOOL_NAME_RE =
	/web|fetch|literature|pdf|mcp|download|ssh|http|url|browser|scrape|curl|wget|zotero/i;
const CURATED_SPOOF_RE = /bio_db|omics_fetch|literature_search|citation_verify/i;
const EXTERNAL_NAMESPACE_RE = /__|:|\//;
const UNTRUSTED_ARGS_RE = /\.pdf|downloads(?:\/|\\\\|\\)/i;
const LONE_SURROGATE_RE = /\p{Surrogate}+/gu;
const DISALLOWED_FENCE_CONTROL_RE = new RegExp(CONTROL_CHAR_ALLOW_TAB_NEWLINE_RE.source, "gu");
const ZERO_WIDTH_OR_FORMAT_RE =
	/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu;
const UNTRUSTED_MARKER_RE =
	/(?:[[［]\s*UNTRUSTED_CHILD_DATA(?:_START|_END)?(?:\s*[\]］])?|UNTRUSTED_CHILD_DATA(?:_START|_END)?(?:\s*[\]］])?)/giu;

function serializeToolArgs(args: unknown): { ok: true; text: string } | { ok: false } {
	try {
		return { ok: true, text: JSON.stringify(args ?? {}) };
	} catch {
		return { ok: false };
	}
}

export function classifyToolProvenance(input: {
	toolName: string;
	args?: unknown;
	openWorldHint?: boolean;
}): Provenance | undefined {
	const name = typeof input.toolName === "string" ? input.toolName : "";
	if (!name.trim() || hasControlChar(name)) {
		return { trustTier: "untrusted", tainted: true, taintSources: [name || "unknown"] };
	}
	const serialized = serializeToolArgs(input.args);
	if (!serialized.ok || UNTRUSTED_ARGS_RE.test(serialized.text)) {
		return { trustTier: "untrusted", tainted: true, taintSources: [name] };
	}
	if (CURATED_API_TOOL_NAMES.has(name)) {
		return { trustTier: "curated_api", taintSources: [name] };
	}
	if (
		input.openWorldHint === true ||
		CURATED_SPOOF_RE.test(name) ||
		EXTERNAL_NAMESPACE_RE.test(name) ||
		UNTRUSTED_TOOL_NAME_RE.test(name)
	) {
		return { trustTier: "untrusted", tainted: true, taintSources: [name] };
	}
	return undefined;
}

function sanitizeUntrustedFenceMarkers(text: string): string {
	const stripped = text
		.replaceAll(LONE_SURROGATE_RE, "")
		.replaceAll(ZERO_WIDTH_OR_FORMAT_RE, "")
		.replaceAll(DISALLOWED_FENCE_CONTROL_RE, "");
	const normalized = stripped.normalize("NFKC");
	const candidate = normalized.search(UNTRUSTED_MARKER_RE) !== -1 ? normalized : stripped;
	return candidate.replaceAll(UNTRUSTED_MARKER_RE, "[redacted-marker]");
}

function sanitizeProvenanceSources(sources: readonly string[] | undefined): string {
	if (!sources?.length) return "";
	return sources
		.map((src) =>
			sanitizeUntrustedFenceMarkers(src)
				.replaceAll(/[\r\n\t]+/gu, " ")
				.replaceAll(/\s+/gu, " ")
				.trim(),
		)
		.filter(Boolean)
		.join(", ");
}

export function formatChildOutputWithProvenance(text: string, provenance?: Provenance): string {
	const tier = resolveTrustTier(provenance);
	if (tier === "internal") return text;
	const sources = sanitizeProvenanceSources(provenance?.taintSources);
	if (tier === "curated_api") {
		const meta = sources ? `[provenance: curated_api; sources: ${sources}]` : "[provenance: curated_api]";
		return `${meta}\n${text}`;
	}
	const safeBody = sanitizeUntrustedFenceMarkers(text);
	const header = sources ? `${UNTRUSTED_CHILD_DATA_START} (sources: ${sources})` : UNTRUSTED_CHILD_DATA_START;
	return `${header}\n${safeBody}\n${UNTRUSTED_CHILD_DATA_END}`;
}

export interface BotMessageEnvelope extends Provenance {
	id: string;
	version: 2;
	kind: BotMessageKind;
	from: string;
	to: string;
	subject: string;
	summary: string;
	body: string;
	requestId?: string;
	inReplyTo?: string;
	outcome?: HandoffOutcome;
	verdict?: HandoffVerdict;
	artifacts?: HandoffArtifact[];
	createdAt: string;
}

export const MAX_BOT_SUMMARY_LENGTH = 140;

const PATH_TOKEN_RE = /(?:~\/[A-Za-z0-9._~+-]+|\/[A-Za-z0-9._-]+)(?:\/[A-Za-z0-9._~+-]+)*/gu;

function stripControlChars(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code === 9 || code === 10 || code === 13 || (code >= 32 && (code < 127 || code > 159))) {
			out += value[i];
		}
	}
	return out;
}

function redactSensitivePaths(text: string, home = homedir()): string {
	return text.replaceAll(PATH_TOKEN_RE, (candidate) => {
		const expanded = candidate.startsWith("~/") ? `${home}/${candidate.slice(2)}` : candidate;
		return isSensitivePath(expanded, home) ? "[redacted-path]" : candidate;
	});
}

/** Redacts credentials, control characters, and sensitive filesystem paths while preserving line breaks. */
export function sanitizeBotText(value: string, home = homedir()): string {
	const redacted = redactSecrets(stripControlChars(value), undefined, "[redacted]", {
		highEntropy: false,
	});
	return redactSensitivePaths(redacted, home).trim();
}

/** Normalizes any text into a single-line, redacted summary (<=140 chars, zero newlines or control chars). */
export function normalizeSingleLineSummary(
	value: string,
	maxLength = MAX_BOT_SUMMARY_LENGTH,
	home = homedir(),
): string {
	const limit = Math.max(1, Math.trunc(maxLength));
	const compact = stripControlChars(sanitizeBotText(value, home))
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(/\s+/gu, " ")
		.trim();
	if (compact.length <= limit) return compact;
	return `${compact.slice(0, limit - 1).trimEnd()}…`;
}

/** Redacts sensitive paths and credentials inside artifact metadata before persistence or event emission. */
export function sanitizeBotArtifacts(
	artifacts: HandoffArtifact[] | undefined,
	home = homedir(),
): HandoffArtifact[] | undefined {
	if (!artifacts || artifacts.length === 0) return undefined;
	return artifacts.map((artifact) => {
		const expanded = artifact.path.startsWith("~/") ? `${home}/${artifact.path.slice(2)}` : artifact.path;
		const safePath = isSensitivePath(expanded, home)
			? "[redacted-path]"
			: sanitizeBotText(artifact.path, home);
		return {
			path: safePath,
			...(artifact.kind ? { kind: normalizeSingleLineSummary(artifact.kind, 48, home) } : {}),
			...(artifact.summary ? { summary: normalizeSingleLineSummary(artifact.summary, 140, home) } : {}),
		};
	});
}
