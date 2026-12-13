import { homedir } from "node:os";
import { isSensitivePath } from "@gyoungwe/node-runtime/sensitive-path";
import type { HandoffArtifact, HandoffOutcome, HandoffVerdict } from "./types-receipt.js";

export type BotMessageKind = "handoff" | "question" | "reply" | "status" | "done";

export interface BotMessageEnvelope {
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

const CREDENTIAL_VALUE_RE =
	/\bBearer\s+[A-Za-z0-9._~+/-]+=*|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9_]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bglpat-[A-Za-z0-9_-]{8,}|\bxox[baprs]-[A-Za-z0-9-]{8,}|\bAIza[A-Za-z0-9_-]{12,}|\bAKIA[0-9A-Z]{12,}|\bBasic\s+[A-Za-z0-9+/=]{12,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/giu;
const URL_CRED_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;
const CREDENTIAL_ASSIGNMENT_RE =
	/\b[A-Za-z0-9_.-]*(?:token|secret|pass(?:word|wd)|api[-_]?key|auth(?:orization)?|cookie|credential|private[-_]?key)["']?\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu;
const CREDENTIAL_FLAG_RE =
	/(?:--?[A-Za-z0-9_-]*(?:password|passwd|token|secret|api[-_]?key|credential))(?:\s+|=)(?:"[^"]*"|'[^']*'|\S+)/giu;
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
	const redacted = stripControlChars(value)
		.replaceAll(URL_CRED_RE, "$1[redacted]@")
		.replaceAll(CREDENTIAL_VALUE_RE, "[redacted]")
		.replaceAll(CREDENTIAL_FLAG_RE, "--secret [redacted]")
		.replaceAll(CREDENTIAL_ASSIGNMENT_RE, "credential=[redacted]");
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
