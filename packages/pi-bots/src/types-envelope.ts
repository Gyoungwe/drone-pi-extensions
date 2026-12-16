import { homedir } from "node:os";
import { redactSecrets } from "@gyoungwe/node-runtime/scrub-secrets";
import { isSensitivePath } from "@gyoungwe/node-runtime/sensitive-path";
import type { HandoffArtifact, HandoffOutcome, HandoffVerdict } from "./types-receipt.js";

export type BotMessageKind = "handoff" | "question" | "reply" | "status" | "done";

export interface Provenance {
	tainted?: boolean;
	taintSources?: readonly string[];
}

export function mergeTaint(...inputs: (Provenance | undefined)[]): Provenance {
	const taintSources = [...new Set(inputs.flatMap((input) => input?.taintSources ?? []))];
	return taintSources.length || inputs.some((input) => input?.tainted) ? { tainted: true, taintSources } : {};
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
