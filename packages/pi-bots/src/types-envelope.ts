import { homedir } from "node:os";
import { redactSecrets } from "@gyoungwe/node-runtime/scrub-secrets";
import { isSensitivePath } from "@gyoungwe/node-runtime/sensitive-path";
import type { HandoffArtifact, HandoffOutcome, HandoffVerdict } from "./types-receipt.js";

export type BotMessageKind = "handoff" | "question" | "reply" | "status" | "done";

export type TrustTier = "internal" | "curated_api" | "untrusted";

export const CURATED_API_TOOL_NAMES: ReadonlySet<string> = new Set([
	"bio_db",
	"omics_fetch",
	"literature_search",
	"citation_verify",
]);

export const UNTRUSTED_CHILD_DATA_START = "[UNTRUSTED_CHILD_DATA_START]";
export const UNTRUSTED_CHILD_DATA_END = "[UNTRUSTED_CHILD_DATA_END]";

export interface Provenance {
	trustTier?: TrustTier;
	tainted?: boolean;
	taintSources?: readonly string[];
}

export function resolveTrustTier(provenance?: Provenance): TrustTier {
	if (!provenance) return "internal";
	if (provenance.trustTier === "untrusted" || provenance.tainted) return "untrusted";
	if (provenance.trustTier === "curated_api") return "curated_api";
	if ((provenance.taintSources?.length ?? 0) > 0) return "untrusted";
	return "internal";
}

export function mergeTaint(...inputs: (Provenance | undefined)[]): Provenance {
	const taintSources = [...new Set(inputs.flatMap((input) => input?.taintSources ?? []))];
	const hasTier = inputs.some((input) => input?.trustTier !== undefined);
	const isUntrusted = inputs.some(
		(input) =>
			input?.trustTier === "untrusted" ||
			input?.tainted === true ||
			((input?.taintSources?.length ?? 0) > 0 && input?.trustTier !== "curated_api"),
	);
	if (isUntrusted) {
		return {
			...(hasTier ? { trustTier: "untrusted" as const } : {}),
			tainted: true,
			taintSources,
		};
	}
	const isCurated = inputs.some((input) => input?.trustTier === "curated_api");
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
const ZERO_WIDTH_OR_FORMAT_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu;
const UNTRUSTED_MARKER_RE = /(?:[[［]\s*)?UNTRUSTED_CHILD_DATA(?:_START|_END)?(?:\s*[\]］])?/giu;

function hasAsciiControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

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
	if (!name.trim() || hasAsciiControlChar(name)) {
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
	const stripped = text.replaceAll(ZERO_WIDTH_OR_FORMAT_RE, "");
	const normalized = stripped.normalize("NFKC");
	const candidate = normalized.search(UNTRUSTED_MARKER_RE) !== -1 ? normalized : stripped;
	return candidate.replaceAll(UNTRUSTED_MARKER_RE, "[redacted-marker]");
}

export function formatChildOutputWithProvenance(text: string, provenance?: Provenance): string {
	const tier = resolveTrustTier(provenance);
	if (tier === "internal") return text;
	const sources = provenance?.taintSources?.length ? provenance.taintSources.join(", ") : "";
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
		if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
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
