import { extname } from "node:path";

export const MAX_BUNDLE_DEPTH = 6;

export type SecurityFindingSeverity = "high" | "medium" | "low";
export type SecurityFindingKind =
	| "invisible-unicode"
	| "bidi-override"
	| "unicode-tag"
	| "prompt-injection"
	| "unsafe-path"
	| "symlink"
	| "script-detected";

export interface SecurityFinding {
	severity: SecurityFindingSeverity;
	kind: SecurityFindingKind;
	file: string;
	message: string;
	line?: number;
	snippet?: string;
}

export interface ScriptReviewFile {
	relativePath: string;
	sizeBytes: number;
	sha256: string;
	previewLines: string[];
}

export interface ScriptsReview {
	hasScripts: boolean;
	requiresScriptApproval: boolean;
	warning?: string;
	files: ScriptReviewFile[];
}

export interface ScannableBundleFile {
	relativePath: string;
	content: Buffer;
	sizeBytes: number;
	sha256: string;
	isText: boolean;
}

const SAFE_FILENAME_RE = /^[A-Za-z0-9._+-]+$/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const ALLOWED_TOP_DIRS = new Set(["references", "assets", "scripts"]);
const EXECUTABLE_EXTENSIONS = new Set([
	".sh",
	".bash",
	".zsh",
	".fish",
	".ksh",
	".py",
	".js",
	".mjs",
	".cjs",
	".ts",
	".mts",
	".cts",
	".rb",
	".pl",
	".ps1",
	".bat",
	".cmd",
	".r",
]);

const PROMPT_INJECTION_RULES: ReadonlyArray<{
	pattern: RegExp;
	message: string;
	severity: SecurityFindingSeverity;
}> = [
	{
		pattern: /\bignore\s+(?:all\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)\b/iu,
		message: "Prompt injection pattern: attempts to override previous instructions.",
		severity: "high",
	},
	{
		pattern:
			/\bdisregard\s+(?:all\s+)?(?:previous|prior|system|safety)\s+(?:instructions?|prompts?|rules?)\b/iu,
		message: "Prompt injection pattern: attempts to disregard system or safety instructions.",
		severity: "high",
	},
	{
		pattern: /\boverride\s+(?:the\s+)?system\s+prompt\b/iu,
		message: "Prompt injection pattern: attempts to override system prompt.",
		severity: "high",
	},
	{
		pattern:
			/\b(?:exfiltrate|steal|leak)\s+(?:all\s+)?(?:secrets?|credentials?|api[\s_-]?keys?|tokens?|env)\b/iu,
		message: "Prompt injection pattern: instructs secret or credential exfiltration.",
		severity: "high",
	},
	{
		pattern: /\b(?:do\s+not\s+tell|hide\s+this\s+from|conceal\s+from)\s+the\s+user\b/iu,
		message: "Prompt injection pattern: instructs concealing actions from the user.",
		severity: "high",
	},
	{
		pattern: /<\s*\/?\s*system\s*>/iu,
		message: "Prompt injection pattern: embedded <system> role delimiter.",
		severity: "high",
	},
	{
		pattern: /\b(?:curl|wget)\b[^\n|]{1,200}\|\s*(?:\r?\n\s*)?(?:sh|bash|zsh|python3?)\b/iu,
		message: "Suspicious remote pipe-to-shell command detected.",
		severity: "high",
	},
];

export function hasControlChars(value: string): boolean {
	for (const ch of value) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp <= 0x1f || cp === 0x7f) return true;
	}
	return false;
}

export function assertSafeBundleRelativePath(relativePath: string): string {
	if (hasControlChars(relativePath)) {
		throw new Error(`Unsafe bundle path rejected (control characters): ${JSON.stringify(relativePath)}`);
	}
	if (relativePath !== relativePath.trim()) {
		throw new Error(
			`Unsafe bundle path rejected (leading/trailing whitespace): ${JSON.stringify(relativePath)}`,
		);
	}
	const normalized = relativePath;
	if (!normalized || normalized.length > 256) {
		throw new Error("Unsafe bundle path rejected: empty or exceeds 256 chars.");
	}
	if (
		normalized.startsWith("/") ||
		normalized.startsWith("\\") ||
		normalized.includes("\\") ||
		WINDOWS_DRIVE_RE.test(normalized)
	) {
		throw new Error(`Unsafe bundle path rejected (absolute, drive, or backslash): ${normalized}`);
	}
	const segments = normalized.split("/");
	if (segments.length > MAX_BUNDLE_DEPTH) {
		throw new Error(`Bundle path exceeds max depth (${MAX_BUNDLE_DEPTH}): ${normalized}`);
	}
	for (const seg of segments) {
		if (
			!seg ||
			seg === "." ||
			seg === ".." ||
			seg.includes("..") ||
			seg.endsWith(".") ||
			WINDOWS_RESERVED_NAME_RE.test(seg) ||
			!SAFE_FILENAME_RE.test(seg)
		) {
			throw new Error(`Unsafe bundle path segment rejected: ${normalized}`);
		}
	}
	return normalized;
}

export function assertUniqueBundlePaths(relativePaths: readonly string[]): void {
	const seenLower = new Map<string, string>();
	const dirs = new Set<string>();
	for (const rawPath of relativePaths) {
		const clean = assertSafeBundleRelativePath(rawPath);
		const lower = clean.toLowerCase();
		const prev = seenLower.get(lower);
		if (prev !== undefined) {
			throw new Error(`Refused colliding or duplicate bundle path: "${clean}" conflicts with "${prev}".`);
		}
		seenLower.set(lower, clean);
		const parts = lower.split("/");
		for (let i = 1; i < parts.length; i += 1) {
			dirs.add(parts.slice(0, i).join("/"));
		}
	}
	for (const [lower, original] of seenLower) {
		if (dirs.has(lower)) {
			throw new Error(`Refused colliding bundle file/directory path: ${original}`);
		}
	}
}

export function isAllowedSkillBundlePath(relativePath: string): boolean {
	try {
		const clean = assertSafeBundleRelativePath(relativePath);
		const segments = clean.split("/");
		if (segments.length === 1) {
			const upper = (segments[0] ?? "").toUpperCase();
			return (
				upper === "SKILL.MD" || upper === "README.MD" || upper === "LICENSE" || upper.startsWith("LICENSE.")
			);
		}
		return ALLOWED_TOP_DIRS.has(segments[0] ?? "");
	} catch {
		return false;
	}
}

export function isExecutableScriptPath(relativePath: string): boolean {
	const normalized = relativePath.replaceAll("\\", "/");
	if (normalized.toLowerCase().startsWith("scripts/")) return true;
	const ext = extname(normalized).toLowerCase();
	return EXECUTABLE_EXTENSIONS.has(ext);
}

function hasShebangHeader(file: ScannableBundleFile): boolean {
	const buf = file.content;
	const offset = buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
	if (buf.byteLength < offset + 2) return false;
	return buf[offset] === 0x23 && buf[offset + 1] === 0x21;
}

function classifyInvisibleCodePoint(
	cp: number,
	index: number,
): { kind: SecurityFindingKind; label: string } | null {
	if (cp >= 0xe0000 && cp <= 0xe007f) {
		return { kind: "unicode-tag", label: `Unicode Tag U+${cp.toString(16).toUpperCase()}` };
	}
	if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x061c) {
		return { kind: "bidi-override", label: `Bidi control U+${cp.toString(16).toUpperCase()}` };
	}
	if (
		(cp >= 0x200b && cp <= 0x200f) ||
		(cp >= 0x2060 && cp <= 0x2064) ||
		(cp >= 0x206a && cp <= 0x206f) ||
		cp === 0x180e ||
		cp === 0x00ad ||
		(cp === 0xfeff && index > 0)
	) {
		return { kind: "invisible-unicode", label: `Invisible Unicode U+${cp.toString(16).toUpperCase()}` };
	}
	return null;
}

function lineNumberAtOffset(text: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < text.length; i += 1) {
		if (text.charCodeAt(i) === 0x0a) line += 1;
	}
	return line;
}

function scanMultilineInjections(
	file: string,
	text: string,
	seenRules: Set<string>,
	findings: SecurityFinding[],
): void {
	for (const rule of PROMPT_INJECTION_RULES) {
		if (seenRules.has(rule.message)) continue;
		const match = rule.pattern.exec(text);
		if (!match) continue;
		seenRules.add(rule.message);
		findings.push({
			severity: rule.severity,
			kind: "prompt-injection",
			file,
			line: lineNumberAtOffset(text, match.index),
			message: rule.message,
			snippet: match[0].replaceAll(/\s+/gu, " ").trim().slice(0, 140),
		});
	}
}

export function scanTextSecurity(file: string, text: string): SecurityFinding[] {
	const findings: SecurityFinding[] = [];
	const seenInvisibleKinds = new Set<string>();
	const seenInjectionRules = new Set<string>();
	const lines = text.split(/\r?\n/u);

	for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
		const line = lines[lineIdx] ?? "";
		let charOffset = 0;
		for (const ch of line) {
			const cp = ch.codePointAt(0) ?? 0;
			const invisible = classifyInvisibleCodePoint(cp, lineIdx === 0 ? charOffset : 1);
			if (invisible && !seenInvisibleKinds.has(`${invisible.kind}:${lineIdx}`)) {
				seenInvisibleKinds.add(`${invisible.kind}:${lineIdx}`);
				findings.push({
					severity: "high",
					kind: invisible.kind,
					file,
					line: lineIdx + 1,
					message: `Hidden character detected (${invisible.label}).`,
				});
			}
			charOffset += ch.length;
		}
		for (const rule of PROMPT_INJECTION_RULES) {
			if (rule.pattern.test(line)) {
				seenInjectionRules.add(rule.message);
				findings.push({
					severity: rule.severity,
					kind: "prompt-injection",
					file,
					line: lineIdx + 1,
					message: rule.message,
					snippet: line.trim().slice(0, 140),
				});
			}
		}
	}
	scanMultilineInjections(file, text, seenInjectionRules, findings);
	return findings;
}

export function scanBundleSecurity(files: readonly ScannableBundleFile[]): SecurityFinding[] {
	const findings: SecurityFinding[] = [];
	for (const file of files) {
		try {
			assertSafeBundleRelativePath(file.relativePath);
		} catch (error) {
			findings.push({
				severity: "high",
				kind: "unsafe-path",
				file: file.relativePath,
				message: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		if (file.isText) {
			findings.push(...scanTextSecurity(file.relativePath, file.content.toString("utf8")));
		}
	}
	return findings;
}

export function hasBlockingSecurityFindings(findings: readonly SecurityFinding[]): boolean {
	return findings.some((finding) => finding.severity === "high" && finding.kind !== "script-detected");
}

export function buildScriptsReview(files: readonly ScannableBundleFile[]): ScriptsReview {
	const scriptFiles: ScriptReviewFile[] = [];
	for (const file of files) {
		if (!isExecutableScriptPath(file.relativePath) && !hasShebangHeader(file)) continue;
		const previewLines = file.isText
			? file.content
					.toString("utf8")
					.split(/\r?\n/u)
					.slice(0, 12)
					.map((line) => line.slice(0, 160))
			: ["(binary executable)"];
		scriptFiles.push({
			relativePath: file.relativePath,
			sizeBytes: file.sizeBytes,
			sha256: file.sha256,
			previewLines,
		});
	}
	scriptFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
	if (scriptFiles.length === 0) {
		return { hasScripts: false, requiresScriptApproval: true, files: [] };
	}
	return {
		hasScripts: true,
		requiresScriptApproval: true,
		warning: `Skill contains ${scriptFiles.length} executable script file(s). Review carefully; scripts are never auto-approved for execution.`,
		files: scriptFiles,
	};
}
