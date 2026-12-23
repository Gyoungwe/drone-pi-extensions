/**
 * Single source of truth for secret redaction across all Pi extensions.
 * Aligned with Drone's `packages/contracts/src/scrub-secrets.ts`. Every pattern
 * starts at a literal or word boundary with bounded repeats so long inputs stay linear.
 */

export type SecretKind = "privateKey" | "authHeader" | "secretFlag" | "secretAssignment";
export type TokenKind = "urlCredential" | "knownToken" | "highEntropy";

export const REDACTED = "[REDACTED]";

const DOUBLE_QUOTED = `"[^"\\\\]*(?:\\\\.[^"\\\\]*)*"?`;
const SINGLE_QUOTED = `'[^'\\\\]*(?:\\\\.[^'\\\\]*)*'?`;
const ESC_DQ_VALUE = `(?:\\\\){1,2}"[^"\\\\]*(?:\\\\(?!\\\\*")[^"\\\\]*)*(?:(?:\\\\){1,2}")?`;
const ESC_SQ_VALUE = `(?:\\\\){1,2}'[^'\\\\]*(?:\\\\(?!\\\\*')[^'\\\\]*)*(?:(?:\\\\){1,2}')?`;
const QUOTED_OR_WORD = `(${DOUBLE_QUOTED}|${SINGLE_QUOTED}|[^\\s"';&|]+)`;
const SECRET_FLAGS =
	"password|passwd|pass|token|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret|client[_-]?secret|secret[_-]?key|access[_-]?key";
const SECRET_NAME =
	"[A-Za-z0-9_-]{0,63}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIAL|COOKIE|AUTHORIZATION)[A-Za-z0-9_-]{0,63}";
const SECRET_COLON_NAME =
	"[A-Za-z0-9_-]{0,63}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIAL|COOKIE)[A-Za-z0-9_-]{0,63}";
const PRIVATE_KEY_RE =
	/-----BEGIN [A-Z0-9 ]{0,40}(?:PRIVATE KEY|CREDENTIAL)-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}(?:PRIVATE KEY|CREDENTIAL)-----|$)/gi;
const PRIVATE_KEY_TAIL_RE =
	/(?:^[A-Za-z0-9+/=]{16,}\r?\n)+-----END [A-Z0-9 ]{0,40}(?:PRIVATE KEY|CREDENTIAL)-----/gim;
const RECALL_SENTINEL_RE = /^__DRONE_RECALL_(?:TOKEN|KEY|VAL)__$/;
const SECRET_HEADER = "(?:[A-Za-z0-9]{1,20}-){0,4}(?:api-?key|token|secret|cookie|password|passwd)";
const JSON_SECRET_BASE =
	"api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|password|passwd|secret|token|credential|credentials|cookie|authorization";
const JSON_SECRET = `(?:[A-Za-z0-9_-]{0,63}(?:${JSON_SECRET_BASE}))(?:[_-]?(?:value|val|raw|plain|str|string|text|\\d+))?`;
const CONFIG_SECRET = "[^\\s=]{0,128}(?:secret|token|password|passwd|_auth|key)[^\\s=]{0,128}";
const TOKENS = [
	"sk-[A-Za-z0-9_-]{10,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{16,}",
	"xox[abposr]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{12,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}",
	"eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]*",
].join("|");

/** In order. A capture group 1 (flag or header name) is kept and only the rest of the match redacted. */
const SECRET_RULES: readonly (readonly [SecretKind | TokenKind, RegExp])[] = [
	["privateKey", PRIVATE_KEY_RE],
	["privateKey", PRIVATE_KEY_TAIL_RE],
	["authHeader", /\b((?:bearer|basic)\s+)[^\s,;"']+/gi],
	[
		"authHeader",
		/\b(Authorization\s*:\s*(?!(?:Bearer|Basic)\s)(?:[A-Za-z][A-Za-z0-9-]{0,19}\s+)?)[^\s"']+/gi,
	],
	["authHeader", new RegExp(`\\b(${SECRET_HEADER}\\s*:\\s*)[^\\s"']+`, "gi")],
	["secretFlag", new RegExp(`(\\s-pass(?:in|out)?\\s+pass:)${QUOTED_OR_WORD}`, "g")],
	[
		"secretFlag",
		new RegExp(`((?:^|\\s)--?(?!no-)(?:[a-z]{1,12}-)?(?:${SECRET_FLAGS})(?:=|\\s+))${QUOTED_OR_WORD}`, "gi"),
	],
	[
		"secretFlag",
		new RegExp(
			`(\\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)\\b[^\\n;&|]{0,500}?\\s-p)${QUOTED_OR_WORD}`,
			"g",
		),
	],
	[
		"secretFlag",
		new RegExp(`(\\b(?:docker|podman)\\s+login\\b[^\\n;&|]{0,500}?\\s-p\\s*)${QUOTED_OR_WORD}`, "g"),
	],
	["secretFlag", new RegExp(`(\\bsshpass\\s+-p\\s*)${QUOTED_OR_WORD}`, "g")],
	["secretFlag", new RegExp(`(\\bredis-cli\\b[^\\n;&|]{0,500}?\\s-a\\s+)${QUOTED_OR_WORD}`, "g")],
	["secretFlag", /(\bcurl\b[^\n;&|]{0,500}?\s(?:-u\s*|--user(?:=|\s+))["']?[^\s:"']{0,128}:)[^\s"']+/g],
	[
		"secretFlag",
		new RegExp(`(\\bconfig(?:ure)?\\s+set\\s+${CONFIG_SECRET}(?:=|\\s+))${QUOTED_OR_WORD}`, "gi"),
	],
	["secretAssignment", new RegExp(`\\b(${SECRET_NAME}\\s*=\\s*)${QUOTED_OR_WORD}`, "gi")],
	["secretAssignment", new RegExp(`\\b(${SECRET_COLON_NAME}\\s*:\\s*)${QUOTED_OR_WORD}`, "gi")],
	[
		"secretAssignment",
		new RegExp(`(["']${JSON_SECRET}["']\\s*[:=]\\s*)(${DOUBLE_QUOTED}|${SINGLE_QUOTED})`, "gi"),
	],
	[
		"secretAssignment",
		new RegExp(
			`((?:\\\\){1,2}["']${JSON_SECRET}(?:\\\\){1,2}["']\\s*[:=]\\s*)(${ESC_DQ_VALUE}|${ESC_SQ_VALUE})`,
			"gi",
		),
	],
	["secretAssignment", new RegExp(`(["']${JSON_SECRET}["']\\s*=\\s*)[^\\s"';&|]+`, "gi")],
	["urlCredential", /(\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s/@:"']{0,256}:)[^\s/@"']{1,256}(?=@)/gi],
	["urlCredential", /(\b[a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/@:"'[]{20,256}(?=@)/gi],
	["knownToken", new RegExp(`(?<![A-Za-z0-9])(?:${TOKENS})`, "g")],
];

const HIGH_ENTROPY: readonly (readonly [RegExp, (run: string) => boolean])[] = [
	[/[A-Za-z0-9+_-]{32,}={0,2}/g, (run) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run)],
	[/[A-Za-z0-9]{32,}/g, (run) => /[0-9]/.test(run) && /[A-Za-z]/.test(run)],
];

/** Replace secrets with `REDACTED` (or a per-kind placeholder), keeping flag and header names. */
export function redactSecrets(
	text: string,
	count?: (kind: SecretKind | TokenKind) => void,
	placeholder: string | ((kind: SecretKind | TokenKind) => string) = REDACTED,
	options?: { highEntropy?: boolean; keepPrefix?: boolean },
): string {
	let out = text;
	const keepPrefix = options?.keepPrefix !== false;
	const marker = (kind: SecretKind | TokenKind) =>
		typeof placeholder === "function" ? placeholder(kind) : placeholder;
	for (const [kind, pattern] of SECRET_RULES) {
		if (pattern === PRIVATE_KEY_TAIL_RE && !out.includes("-----END ")) continue;
		const token = marker(kind);
		out = out.replace(pattern, (match: string, keep: unknown) => {
			const kept = typeof keep === "string" ? keep : "";
			const val = match.slice(kept.length);
			if (
				val === token ||
				val === REDACTED ||
				val === `pass:${token}` ||
				val === `pass:${REDACTED}` ||
				RECALL_SENTINEL_RE.test(val)
			)
				return match;
			count?.(kind);
			return keepPrefix ? `${kept}${token}` : token;
		});
	}
	if (options?.highEntropy !== false) {
		const entropyToken = marker("highEntropy");
		for (const [pattern, looksRandom] of HIGH_ENTROPY) {
			out = out.replace(pattern, (run) => {
				if (!looksRandom(run)) return run;
				count?.("highEntropy");
				return entropyToken;
			});
		}
	}
	return out;
}

/** Scrub secrets, strip control characters, fold whitespace and cut to `limit` characters. */
export function scrubText(text: string, limit: number): string {
	const clean = redactSecrets(text.replaceAll(/(?![\n\t])\p{Cc}/gu, ""))
		.replaceAll(/\s+/g, " ")
		.trim();
	return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

/** Recall-safe redaction: strips URL credentials/query/hash first, then delegates secret scrubbing to `redactSecrets`. */
export function redactRecallText(text: string): string {
	const urlsStripped = text.replaceAll(/https?:\/\/[^\s<>()"']+/giu, (url) => {
		try {
			const parsed = new URL(url);
			parsed.username = "";
			parsed.password = "";
			parsed.search = "";
			parsed.hash = "";
			return parsed.toString();
		} catch {
			return "[redacted URL]";
		}
	});
	// Redact PEM blocks first so embedded token substrings cannot interfere, then known tokens & single-dash flags.
	const preTagged = urlsStripped
		.replaceAll(PRIVATE_KEY_RE, "__DRONE_RECALL_KEY__")
		.replaceAll(new RegExp(`\\b(?:${TOKENS})`, "g"), "__DRONE_RECALL_TOKEN__")
		.replaceAll(
			/(\\?["'])--?(?:api[_-]?key|access[_-]?token|token|secret|password|authorization|credential)(?:\\?["'])\s*,\s*(\\?["'])[^"'\\]*(\\?["'])/giu,
			"$1$2[redacted]$3",
		)
		.replaceAll(
			/((?:^|\s)-(?:api[_-]?key|access[_-]?token|token|secret|password|authorization|credential)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
			"$1__DRONE_RECALL_VAL__",
		);
	return redactSecrets(
		preTagged,
		undefined,
		(kind) =>
			kind === "knownToken"
				? "__DRONE_RECALL_TOKEN__"
				: kind === "privateKey"
					? "__DRONE_RECALL_KEY__"
					: "__DRONE_RECALL_VAL__",
		{ highEntropy: false },
	)
		.replaceAll("__DRONE_RECALL_TOKEN__", "[redacted token]")
		.replaceAll("__DRONE_RECALL_KEY__", "[redacted key]")
		.replaceAll("__DRONE_RECALL_VAL__", "[redacted]");
}

export { redactRecallText as redactRecall };
