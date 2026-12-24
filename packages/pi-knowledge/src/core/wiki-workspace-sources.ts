import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_WORKSPACE_SOURCES = 12;
export const MAX_WORKSPACE_SOURCE_PATH_LENGTH = 240;
export const MAX_WORKSPACE_SOURCE_BYTES = 64 * 1024 * 1024;

export const ALLOWED_WORKSPACE_SOURCE_EXTENSIONS = new Set([
	".md",
	".txt",
	".png",
	".jpg",
	".jpeg",
	".webp",
	".pdf",
	".py",
	".r",
	".json",
	".yaml",
	".yml",
	".csv",
	".tsv",
]);

const SENSITIVE_SUBSTRING_RE =
	/(?:id_rsa|id_ed25519|id_dsa|id_ecdsa|credential|secret|token|apikey|api_key|api-key|privkey|private_key|private-key|privatekey|accesskey|access_key|secretkey|secret_key|authkey|masterkey|password|passwd|shadow|npmrc|netrc|pypirc|kubeconfig)/i;

const SENSITIVE_TOKENS = new Set([
	"key",
	"keys",
	"env",
	"ssh",
	"aws",
	"gnupg",
	"pem",
	"p12",
	"pfx",
	"jks",
	"keystore",
]);

const AMBIGUOUS_LINK_CHAR_RE = /[[\]#|\r\n]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function hasControlChar(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

export interface WorkspaceSourceReceipt {
	kind: "workspace";
	path: string;
	hash: string;
	bytes: number;
	startLine: number;
	endLine: number;
	excerptHash: string;
}

function workspaceSourceError(message: string, field: string): Error {
	return Object.assign(new Error(message), {
		code: "invalid-workspace-source",
		field,
		retryable: false,
	});
}

function isSafeWorkspaceSegment(segment: string): boolean {
	if (!segment || segment === "." || segment === ".." || segment.startsWith(".")) return false;
	if (SENSITIVE_SUBSTRING_RE.test(segment)) return false;
	const tokens = segment
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
	return !tokens.some((token) => SENSITIVE_TOKENS.has(token));
}

export function validateWorkspaceSourcePath(path: unknown, field = "workspace_sources"): string {
	if (
		typeof path !== "string" ||
		!path ||
		path.trim() !== path ||
		path.length > MAX_WORKSPACE_SOURCE_PATH_LENGTH
	) {
		throw workspaceSourceError(
			`${field}: expected a non-empty project-relative path (max ${MAX_WORKSPACE_SOURCE_PATH_LENGTH} chars)`,
			field,
		);
	}
	if (
		hasControlChar(path) ||
		AMBIGUOUS_LINK_CHAR_RE.test(path) ||
		path.includes("\\") ||
		path.includes("://")
	) {
		throw workspaceSourceError(`${field}: path contains disallowed characters or URL syntax`, field);
	}
	if (path.startsWith("/") || /^[a-zA-Z]:/.test(path) || isAbsolute(path)) {
		throw workspaceSourceError(`${field}: expected a path relative to the current project workspace`, field);
	}
	const segments = path.split("/");
	if (segments.some((segment) => !isSafeWorkspaceSegment(segment))) {
		throw workspaceSourceError(
			`${field}: hidden, traversal, or sensitive credential paths are not allowed`,
			field,
		);
	}
	const extension = extname(path).toLowerCase();
	if (!ALLOWED_WORKSPACE_SOURCE_EXTENSIONS.has(extension)) {
		throw workspaceSourceError(
			`${field}: unsupported file extension "${extension || "(none)"}" for workspace_sources`,
			field,
		);
	}
	return path;
}

export function validateWorkspaceSourcePaths(paths: unknown): asserts paths is string[] {
	if (!Array.isArray(paths) || !paths.length || paths.length > MAX_WORKSPACE_SOURCES) {
		throw workspaceSourceError(
			`workspace_sources: supply 1–${MAX_WORKSPACE_SOURCES} distinct project-workspace-relative reference files`,
			"workspace_sources",
		);
	}
	const seen = new Set<string>();
	for (let index = 0; index < paths.length; index++) {
		const normalized = validateWorkspaceSourcePath(paths[index], `workspace_sources[${index}]`);
		if (seen.has(normalized)) {
			throw workspaceSourceError(
				`workspace_sources[${index}]: duplicate workspace source path`,
				`workspace_sources[${index}]`,
			);
		}
		seen.add(normalized);
	}
}

export function validateWorkspaceSourceReceipt(source: unknown): asserts source is WorkspaceSourceReceipt {
	if (!source || typeof source !== "object" || Array.isArray(source)) {
		throw workspaceSourceError("Invalid workspace source receipt", "workspace_sources");
	}
	const record = source as Record<string, unknown>;
	if (record.kind !== "workspace") {
		throw workspaceSourceError("Expected a workspace source receipt", "workspace_sources");
	}
	validateWorkspaceSourcePath(record.path, "workspace_sources");
	if (typeof record.hash !== "string" || !SHA256_HEX_RE.test(record.hash)) {
		throw workspaceSourceError("Invalid workspace source sha256 hash", "workspace_sources");
	}
	if (
		typeof record.bytes !== "number" ||
		!Number.isInteger(record.bytes) ||
		record.bytes < 0 ||
		record.bytes > MAX_WORKSPACE_SOURCE_BYTES
	) {
		throw workspaceSourceError("Invalid workspace source byte size", "workspace_sources");
	}
}

function resolveContainedRealFile(
	realCwd: string,
	relPath: string,
	field: string,
): { realTarget: string; size: number } {
	const lexical = resolve(realCwd, relPath);
	const lexicalRel = relative(realCwd, lexical);
	if (!lexicalRel || isAbsolute(lexicalRel) || lexicalRel === ".." || lexicalRel.startsWith(`..${sep}`)) {
		throw workspaceSourceError(`${field}: path escapes the current project workspace`, field);
	}
	let realTarget: string;
	try {
		realTarget = realpathSync.native(lexical);
	} catch {
		throw workspaceSourceError(`${field}: workspace source file does not exist or cannot be resolved`, field);
	}
	const realRel = relative(realCwd, realTarget);
	if (!realRel || isAbsolute(realRel) || realRel === ".." || realRel.startsWith(`..${sep}`)) {
		throw workspaceSourceError(
			`${field}: symlink or resolved path escapes the current project workspace`,
			field,
		);
	}
	validateWorkspaceSourcePath(realRel.split(sep).join("/"), field);
	let info: ReturnType<typeof statSync>;
	try {
		info = statSync(realTarget);
	} catch {
		throw workspaceSourceError(`${field}: workspace source file cannot be inspected`, field);
	}
	if (!info.isFile()) {
		throw workspaceSourceError(`${field}: workspace source must be a regular file`, field);
	}
	if (info.size > MAX_WORKSPACE_SOURCE_BYTES) {
		throw workspaceSourceError(`${field}: workspace source exceeds maximum allowed size`, field);
	}
	return { realTarget, size: info.size };
}

export function collectWorkspaceSourceReceipts(cwd: string, paths: string[]): WorkspaceSourceReceipt[] {
	validateWorkspaceSourcePaths(paths);
	let realCwd: string;
	try {
		realCwd = realpathSync.native(cwd);
		if (!statSync(realCwd).isDirectory()) throw new Error("not-a-directory");
	} catch {
		throw workspaceSourceError("Current project workspace directory is unavailable", "workspace_sources");
	}
	return paths.map((relPath, index) => {
		const field = `workspace_sources[${index}]`;
		const { realTarget } = resolveContainedRealFile(realCwd, relPath, field);
		const bytes = readFileSync(realTarget);
		if (bytes.length > MAX_WORKSPACE_SOURCE_BYTES) {
			throw workspaceSourceError(`${field}: workspace source exceeds maximum allowed size`, field);
		}
		const hash = createHash("sha256").update(bytes).digest("hex");
		return {
			kind: "workspace" as const,
			path: relPath,
			hash,
			bytes: bytes.length,
			startLine: 0,
			endLine: 0,
			excerptHash: hash,
		};
	});
}
