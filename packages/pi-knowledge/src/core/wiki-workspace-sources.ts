import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_WORKSPACE_SOURCES = 12;
export const MAX_WORKSPACE_SOURCE_PATH_LENGTH = 240;
export const MAX_WORKSPACE_SOURCE_BYTES = 64 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

export const ALLOWED_WORKSPACE_SOURCE_EXTENSIONS = new Set(
	".md .txt .png .jpg .jpeg .webp .pdf .py .r .json .yaml .yml .csv .tsv".split(" "),
);

const SENSITIVE_WHOLE_TOKENS = new Set(
	(
		"credential credentials secret secrets token tokens apikey privkey privatekey accesskey secretkey " +
		"authkey masterkey passkey sshkey gpgkey password passwords passwd htpasswd npmrc netrc pypirc " +
		"kubeconfig dotenv ssh aws gnupg pem p12 pfx jks p8 ppk kdbx keystore keyring keyfile " +
		"idrsa ided25519 iddsa idecdsa"
	).split(" "),
);

const STANDALONE_SENSITIVE_STEMS = new Set(["key", "keys", "env", "shadow", "gshadow"]);
const DISGUISED_DOT_PARTS = new Set(["key", "keys", "env", "pem", "p12", "pfx", "jks", "p8", "ppk", "kdbx"]);
const SSH_KEY_ALGORITHMS = new Set(["rsa", "ed25519", "dsa", "ecdsa"]);
const KEY_SENSITIVE_QUALIFIERS = new Set(
	(
		"api private priv secret access auth master ssh gpg pgp signing sign encrypt encryption decrypt " +
		"client host session bearer service deploy tls ssl rsa ecdsa ed25519 dsa aws gcp azure openai " +
		"anthropic gemini github stripe jwt hmac oauth vault kms license pass prod production admin root db database"
	).split(" "),
);

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9])$/iu;
const CONTROL_OR_FORMAT_RE =
	/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u115F\u1160\u3164\uFFA0]/u;
const CONFUSABLE_PATH_SYNTAX_RE = /[\u2024-\u2026\u2215\u2044\u3002\uFF0E\uFF0F\uFF1A\uFF3C\uFF61]/u;
const AMBIGUOUS_LINK_CHAR_RE = /[[\]#|\r\n`<>]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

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

function tokenizeSegment(stem: string): string[] {
	return stem
		.replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

function isSafeWorkspaceSegment(segment: string, isLeaf: boolean): boolean {
	if (
		!segment ||
		segment === "." ||
		segment === ".." ||
		segment.startsWith(".") ||
		segment.endsWith(".") ||
		segment.trim() !== segment
	)
		return false;
	const stem = isLeaf ? segment.slice(0, segment.length - extname(segment).length) : segment;
	if (!stem || stem.startsWith(".") || stem.endsWith(".")) return false;
	const lowerStem = stem.toLowerCase();
	if (STANDALONE_SENSITIVE_STEMS.has(lowerStem)) return false;
	const dotParts = lowerStem.split(".");
	if (
		WINDOWS_RESERVED_NAME_RE.test(dotParts[0] ?? "") ||
		dotParts.some((part) => !part || DISGUISED_DOT_PARTS.has(part))
	)
		return false;
	const tokens = tokenizeSegment(stem);
	if (tokens.some((token, index) => token === "id" && SSH_KEY_ALGORITHMS.has(tokens[index + 1] ?? "")))
		return false;
	if (tokens.some((token) => SENSITIVE_WHOLE_TOKENS.has(token))) return false;
	if (tokens.includes("service") && tokens.includes("account")) return false;
	const hasKeyToken = tokens.includes("key") || tokens.includes("keys");
	if (hasKeyToken && tokens.some((token) => KEY_SENSITIVE_QUALIFIERS.has(token))) return false;
	return true;
}

function validatePathForm(candidate: string, field: string): void {
	if (
		CONTROL_OR_FORMAT_RE.test(candidate) ||
		CONFUSABLE_PATH_SYNTAX_RE.test(candidate) ||
		AMBIGUOUS_LINK_CHAR_RE.test(candidate) ||
		candidate.includes("\\") ||
		candidate.includes(":")
	) {
		throw workspaceSourceError(`${field}: path contains disallowed characters or URL syntax`, field);
	}
	if (candidate.startsWith("/") || isAbsolute(candidate)) {
		throw workspaceSourceError(`${field}: expected a path relative to the current project workspace`, field);
	}
	const segments = candidate.split("/");
	if (segments.some((segment, index) => !isSafeWorkspaceSegment(segment, index === segments.length - 1))) {
		throw workspaceSourceError(
			`${field}: hidden, traversal, or sensitive credential paths are not allowed`,
			field,
		);
	}
	const extension = extname(candidate).toLowerCase();
	if (!ALLOWED_WORKSPACE_SOURCE_EXTENSIONS.has(extension)) {
		throw workspaceSourceError(
			`${field}: unsupported file extension "${extension || "(none)"}" for workspace_sources`,
			field,
		);
	}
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
	validatePathForm(path, field);
	const nfkc = path.normalize("NFKC");
	if (nfkc !== path) validatePathForm(nfkc, field);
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
		const canonicalKey = normalized.normalize("NFC");
		if (seen.has(canonicalKey)) {
			throw workspaceSourceError(
				`workspace_sources[${index}]: duplicate workspace source path`,
				`workspace_sources[${index}]`,
			);
		}
		seen.add(canonicalKey);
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
		record.excerptHash !== undefined &&
		(typeof record.excerptHash !== "string" || !SHA256_HEX_RE.test(record.excerptHash))
	) {
		throw workspaceSourceError("Invalid workspace source excerpt hash", "workspace_sources");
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

function fileSignature(info: {
	dev: number | bigint;
	ino: number | bigint;
	size: number | bigint;
	mtimeMs: number | bigint;
	ctimeMs: number | bigint;
	nlink: number | bigint;
}): string {
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.nlink}`;
}

function assertNoSymlinkSegments(realCwd: string, realRel: string, field: string): void {
	let current = realCwd;
	for (const part of realRel.split(sep)) {
		current = resolve(current, part);
		if (lstatSync(current).isSymbolicLink()) {
			throw workspaceSourceError(`${field}: symlink changed while resolving workspace source`, field);
		}
	}
}

function resolveContainedRealPath(
	realCwd: string,
	relPath: string,
	field: string,
): { lexical: string; realTarget: string } {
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
	assertNoSymlinkSegments(realCwd, realRel, field);
	return { lexical, realTarget };
}

function hashContainedFile(
	realCwd: string,
	relPath: string,
	field: string,
	seenFiles: Set<string>,
): { hash: string; bytes: number } {
	const { lexical, realTarget } = resolveContainedRealPath(realCwd, relPath, field);
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	let fd: number;
	try {
		fd = openSync(realTarget, flags);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EISDIR")
			throw workspaceSourceError(`${field}: workspace source must be a regular file`, field);
		if (code === "ELOOP")
			throw workspaceSourceError(`${field}: symlink changed while opening workspace source`, field);
		throw workspaceSourceError(`${field}: workspace source file cannot be opened`, field);
	}
	try {
		const before = fstatSync(fd);
		if (!before.isFile()) {
			throw workspaceSourceError(`${field}: workspace source must be a regular file`, field);
		}
		if (before.nlink > 1) {
			throw workspaceSourceError(`${field}: hardlinked files are not allowed as workspace sources`, field);
		}
		if (before.size > MAX_WORKSPACE_SOURCE_BYTES) {
			throw workspaceSourceError(`${field}: workspace source exceeds maximum allowed size`, field);
		}
		const inodeKey = `${before.dev}:${before.ino}`;
		if (seenFiles.has(inodeKey)) {
			throw workspaceSourceError(`${field}: duplicate workspace source file`, field);
		}
		seenFiles.add(inodeKey);

		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
		let totalBytes = 0;
		for (;;) {
			const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
			if (!bytesRead) break;
			totalBytes += bytesRead;
			if (totalBytes > MAX_WORKSPACE_SOURCE_BYTES) {
				throw workspaceSourceError(`${field}: workspace source exceeds maximum allowed size`, field);
			}
			hash.update(chunk.subarray(0, bytesRead));
		}
		const after = fstatSync(fd);
		const currentTarget = realpathSync.native(lexical);
		const currentInfo = lstatSync(realTarget);
		if (
			currentTarget !== realTarget ||
			totalBytes !== before.size ||
			!currentInfo.isFile() ||
			after.nlink > 1 ||
			currentInfo.nlink > 1 ||
			fileSignature(before) !== fileSignature(after) ||
			fileSignature(after) !== fileSignature(currentInfo)
		) {
			throw workspaceSourceError(`${field}: workspace source changed while reading`, field);
		}
		return { hash: hash.digest("hex"), bytes: totalBytes };
	} finally {
		closeSync(fd);
	}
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
	const seenFiles = new Set<string>();
	return paths.map((relPath, index) => {
		const field = `workspace_sources[${index}]`;
		const { hash, bytes } = hashContainedFile(realCwd, relPath, field, seenFiles);
		return {
			kind: "workspace" as const,
			path: relPath,
			hash,
			bytes,
			startLine: 0,
			endLine: 0,
			excerptHash: hash,
		};
	});
}
