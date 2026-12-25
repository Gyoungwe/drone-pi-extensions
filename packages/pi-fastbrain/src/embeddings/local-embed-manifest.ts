import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import type { LocalLayaInstallProgress, LocalLayaInstallStage } from "../contracts.js";
import type { LayaDownloadTask } from "../decisions/local-laya-download.js";
import { assertAllowedLayaUrl } from "../decisions/local-laya-manifest.js";
import { computeFileSha256, fileSizeIfExists } from "../decisions/local-laya-tar.js";

export type LocalEmbeddingRole = "query" | "passage";
export type LocalEmbedRuntimeState = "not-installed" | "installing" | "ready-idle" | "running" | "error";

export interface LocalEmbeddingStatusView {
	readonly installed: boolean;
	readonly runtimeReady: boolean;
	readonly platformSupported: boolean;
	readonly modelId: string;
	readonly dimension: number;
	readonly dtype: "q8";
	readonly modelDir: string | null;
	readonly runtimeDir: string | null;
	readonly diskBytes: number;
	readonly state: LocalEmbedRuntimeState;
	readonly progress?: LocalLayaInstallProgress;
	readonly error?: string;
	readonly embeddingUnavailableReason?: string;
	readonly downloadError?: string;
	readonly embedCallCount?: number;
	readonly embedTimeoutCount?: number;
	readonly embedTimeoutRate?: number;
	readonly cacheHitCount?: number;
	readonly inFlightDedupCount?: number;
}

export interface LocalEmbedFileSpec {
	readonly relPath: string;
	readonly hfPath: string;
	readonly bytes: number;
	readonly sha256: string;
}

export interface LocalEmbedModelManifest {
	readonly modelId: string;
	readonly aliases: readonly string[];
	readonly hfRepo: string;
	readonly pinnedRev: string;
	readonly dimension: number;
	readonly dtype: "q8";
	readonly onnxFile: string;
	readonly maxLength: number;
	readonly prefixes: Readonly<Record<LocalEmbeddingRole, string>>;
	readonly files: readonly LocalEmbedFileSpec[];
}

export const LOCAL_EMBED_DEFAULT_MODEL_ID = "multilingual-e5-small";
export const LOCAL_EMBED_ALIAS = "__local__";

const QUANTIZED_ONNX_RE = /(?:^|\/)[^/]*(?:quantized|q8|int8)[^/]*\.onnx$/i;
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

/** Validates a local embedding model identifier against path traversal or directory separators. */
export function assertSafeEmbedModelId(modelId: string): string {
	const trimmed = modelId.trim();
	if (!SAFE_MODEL_ID_RE.test(trimmed) || trimmed.includes("..")) {
		throw new Error(`Unsafe local embedding modelId: ${modelId}`);
	}
	return trimmed;
}

/** Validates a relative model file path against absolute paths, drive letters, NUL bytes, and `..`. */
export function assertSafeRelativeEmbedPath(relPath: string): string {
	if (!relPath || relPath.includes("\0")) {
		throw new Error(`Unsafe local embedding relative path: ${JSON.stringify(relPath)}`);
	}
	const normalized = relPath.replaceAll("\\", "/");
	if (normalized.startsWith("/") || isAbsolute(normalized) || WINDOWS_DRIVE_RE.test(normalized)) {
		throw new Error(`Absolute path is not allowed for local embedding file: ${relPath}`);
	}
	const segments = normalized.split("/");
	if (segments.some((s) => !s || s === "." || s === "..")) {
		throw new Error(`Path traversal is not allowed in local embedding file path: ${relPath}`);
	}
	return segments.join("/");
}

/** Resolves a relative path safely within `rootDir`, rejecting escapes. */
export function resolveSafeEmbedPath(rootDir: string, relPath: string): string {
	const safeRel = assertSafeRelativeEmbedPath(relPath);
	const root = resolve(rootDir);
	const target = resolve(root, ...safeRel.split("/"));
	if (!target.startsWith(root + sep)) {
		throw new Error(`Local embedding file path escapes root directory: ${relPath}`);
	}
	return target;
}

/**
 * Built-in q8-quantized multilingual embedding model (`Xenova/multilingual-e5-small`, 384d).
 * Strictly locks `onnx/model_quantized.onnx` so unquantized 470MB fp32 weights are never fetched.
 */
export const MULTILINGUAL_E5_SMALL_MANIFEST: LocalEmbedModelManifest = {
	modelId: LOCAL_EMBED_DEFAULT_MODEL_ID,
	aliases: [
		LOCAL_EMBED_ALIAS,
		"local:multilingual-e5-small",
		"Xenova/multilingual-e5-small",
		"intfloat/multilingual-e5-small",
	],
	hfRepo: "Xenova/multilingual-e5-small",
	pinnedRev: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
	dimension: 384,
	dtype: "q8",
	onnxFile: "onnx/model_quantized.onnx",
	maxLength: 512,
	prefixes: {
		query: "query: ",
		passage: "passage: ",
	},
	files: [
		{
			relPath: "onnx/model_quantized.onnx",
			hfPath: "onnx/model_quantized.onnx",
			bytes: 118_308_185,
			sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
		},
		{
			relPath: "tokenizer.json",
			hfPath: "tokenizer.json",
			bytes: 17_082_730,
			sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
		},
		{
			relPath: "config.json",
			hfPath: "config.json",
			bytes: 658,
			sha256: "cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1",
		},
	],
};

/** Extensible slot for Chinese-focused `BAAI/bge-small-zh-v1.5` (q8 quantized). */
export const BGE_SMALL_ZH_MANIFEST: LocalEmbedModelManifest = {
	modelId: "bge-small-zh-v1.5",
	aliases: ["local:bge-small-zh-v1.5", "Xenova/bge-small-zh-v1.5", "BAAI/bge-small-zh-v1.5"],
	hfRepo: "Xenova/bge-small-zh-v1.5",
	pinnedRev: "75c43b069aac4d136ba6bc1122f995fedcfd2781",
	dimension: 512,
	dtype: "q8",
	onnxFile: "onnx/model_quantized.onnx",
	maxLength: 512,
	prefixes: {
		query: "为这个句子生成表示以用于检索相关文章：",
		passage: "",
	},
	files: [
		{
			relPath: "onnx/model_quantized.onnx",
			hfPath: "onnx/model_quantized.onnx",
			bytes: 24_010_842,
			sha256: "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
		},
		{
			relPath: "tokenizer.json",
			hfPath: "tokenizer.json",
			bytes: 439_125,
			sha256: "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
		},
		{
			relPath: "config.json",
			hfPath: "config.json",
			bytes: 716,
			sha256: "d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f",
		},
	],
};

export const LOCAL_EMBED_MANIFESTS: Readonly<Record<string, LocalEmbedModelManifest>> = {
	[MULTILINGUAL_E5_SMALL_MANIFEST.modelId]: MULTILINGUAL_E5_SMALL_MANIFEST,
	[BGE_SMALL_ZH_MANIFEST.modelId]: BGE_SMALL_ZH_MANIFEST,
};

/** Resolves a model id or alias (`__local__`, `local:multilingual-e5-small`, etc.) to its manifest. */
export function resolveLocalEmbedManifest(modelId?: string | null): LocalEmbedModelManifest {
	const raw = (modelId ?? "").trim();
	if (!raw || raw === LOCAL_EMBED_ALIAS) return MULTILINGUAL_E5_SMALL_MANIFEST;
	const direct = LOCAL_EMBED_MANIFESTS[raw];
	if (direct) return direct;
	const lower = raw.toLowerCase();
	for (const manifest of Object.values(LOCAL_EMBED_MANIFESTS)) {
		if (manifest.modelId.toLowerCase() === lower) return manifest;
		if (manifest.aliases.some((alias) => alias.toLowerCase() === lower)) return manifest;
	}
	throw new Error(`Unsupported local embedding model: ${raw}`);
}

/** Strictly enforces q8-quantized ONNX weights (blocks unquantized fp32 `model.onnx` and path traversal). */
export function assertQuantizedOnnxFile(onnxFile: string): string {
	const clean = assertSafeRelativeEmbedPath(onnxFile);
	if (!QUANTIZED_ONNX_RE.test(clean)) {
		throw new Error(
			`Local embedding requires a q8 quantized ONNX file (e.g. onnx/model_quantized.onnx), got: ${onnxFile}`,
		);
	}
	return clean;
}

/**
 * Applies model-specific query/passage prefix idempotently (e.g. `"query: "` / `"passage: "` for E5).
 * Handles leading whitespace and case/spacing variants (e.g. `"  QUERY: foo"`, `"query:foo"`).
 */
export function applyEmbeddingRolePrefix(
	text: string,
	role: LocalEmbeddingRole,
	manifest: Pick<LocalEmbedModelManifest, "prefixes"> = MULTILINGUAL_E5_SMALL_MANIFEST,
): string {
	const prefix = manifest.prefixes[role] ?? "";
	if (!prefix) return text;
	const trimmed = text.trimStart();
	const prefixTrimmed = prefix.trimEnd();
	if (trimmed.toLowerCase().startsWith(prefixTrimmed.toLowerCase())) {
		const rest = trimmed.slice(prefixTrimmed.length).trimStart();
		return `${prefix}${rest}`;
	}
	return `${prefix}${text}`;
}

/**
 * Builds prioritized HTTPS download URLs for local embedding weights:
 * 1) Hugging Face Hub (primary)
 * 2) hf-mirror.com (China mainland fallback)
 */
export function buildEmbedDownloadUrls(
	hfPath: string,
	manifest: Pick<LocalEmbedModelManifest, "hfRepo" | "pinnedRev"> = MULTILINGUAL_E5_SMALL_MANIFEST,
): readonly string[] {
	const cleanPath = assertSafeRelativeEmbedPath(hfPath);
	if (/[?#\s]/.test(cleanPath) || /[?#\s]/.test(manifest.hfRepo) || /[?#\s]/.test(manifest.pinnedRev)) {
		throw new Error(`Unsafe characters in embedding download path: ${hfPath}`);
	}
	const urls = [
		`https://huggingface.co/${manifest.hfRepo}/resolve/${manifest.pinnedRev}/${cleanPath}`,
		`https://hf-mirror.com/${manifest.hfRepo}/resolve/${manifest.pinnedRev}/${cleanPath}`,
	];
	for (const url of urls) assertAllowedLayaUrl(url);
	return urls;
}

const HOST_NETWORK_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"all_proxy",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"HF_ENDPOINT",
	"HF_MIRROR",
] as const;

/** Extracts host proxy, CA certificate, and Hugging Face mirror env vars for isolated worker inheritance. */
export function collectHostNetworkEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const inherited: Record<string, string> = {};
	for (const key of HOST_NETWORK_ENV_KEYS) {
		const value = source[key];
		if (typeof value === "string" && value.length > 0) inherited[key] = value;
	}
	return inherited;
}

/** Validates that a directory contains the locked q8 ONNX model, tokenizer.json, and config.json. */
export async function validateLocalEmbedModelDir(
	dirPath: string,
	manifest: Pick<LocalEmbedModelManifest, "onnxFile" | "files"> = MULTILINGUAL_E5_SMALL_MANIFEST,
): Promise<{ ok: true; diskBytes: number } | { ok: false; missing: readonly string[] }> {
	assertQuantizedOnnxFile(manifest.onnxFile);
	const resolved = resolve(dirPath);
	const isDir = await stat(resolved).then(
		(s) => s.isDirectory(),
		() => false,
	);
	if (!isDir) return { ok: false, missing: ["<directory-not-found>"] };
	const realRoot = await realpath(resolved);
	let diskBytes = 0;
	const missing: string[] = [];
	for (const file of manifest.files) {
		const target = resolveSafeEmbedPath(resolved, file.relPath);
		const size = await fileSizeIfExists(target);
		if (size <= 0) {
			missing.push(file.relPath);
			continue;
		}
		const realTarget = await realpath(target);
		if (!realTarget.startsWith(realRoot + sep)) {
			throw new Error(`Local embedding file symlink escapes model directory: ${file.relPath}`);
		}
		diskBytes += size;
	}
	return missing.length === 0 ? { ok: true, diskBytes } : { ok: false, missing };
}

/** Verifies downloaded embedding artifact sizes and SHA-256 digests fail-closed before atomic swap. */
export async function verifyEmbedDownloadTasks(
	tasks: readonly LayaDownloadTask[],
	doneBytes: number,
	push: (stage: LocalLayaInstallStage, bytes: number, file?: string, force?: boolean) => Promise<void>,
): Promise<void> {
	for (const task of tasks) {
		await push("verifying", doneBytes, task.label, true);
		const expectedSha = task.expectedSha256.trim().toLowerCase();
		if (!SHA256_HEX_RE.test(expectedSha)) {
			throw new Error(`Missing or invalid expected SHA-256 digest for ${task.label}`);
		}
		const { sha256, bytes } = await computeFileSha256(task.destPath);
		if (bytes <= 0) throw new Error(`Downloaded empty file for ${task.label}`);
		if (task.expectedBytes > 0 && bytes !== task.expectedBytes)
			throw new Error(`Size mismatch for ${task.label}: expected ${task.expectedBytes}, got ${bytes}`);
		if (sha256 !== expectedSha) throw new Error(`SHA-256 mismatch for ${task.label}`);
	}
}
