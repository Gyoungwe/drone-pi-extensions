import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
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
	pinnedRev: "main",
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
			bytes: 0,
			sha256: "",
		},
		{
			relPath: "tokenizer.json",
			hfPath: "tokenizer.json",
			bytes: 0,
			sha256: "",
		},
		{
			relPath: "config.json",
			hfPath: "config.json",
			bytes: 0,
			sha256: "",
		},
	],
};

/** Extensible slot for Chinese-focused `BAAI/bge-small-zh-v1.5` (q8 quantized). */
export const BGE_SMALL_ZH_MANIFEST: LocalEmbedModelManifest = {
	modelId: "bge-small-zh-v1.5",
	aliases: ["local:bge-small-zh-v1.5", "Xenova/bge-small-zh-v1.5", "BAAI/bge-small-zh-v1.5"],
	hfRepo: "Xenova/bge-small-zh-v1.5",
	pinnedRev: "main",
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
			bytes: 0,
			sha256: "",
		},
		{
			relPath: "tokenizer.json",
			hfPath: "tokenizer.json",
			bytes: 0,
			sha256: "",
		},
		{
			relPath: "config.json",
			hfPath: "config.json",
			bytes: 0,
			sha256: "",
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

/** Strictly enforces q8-quantized ONNX weights (blocks unquantized fp32 `model.onnx`). */
export function assertQuantizedOnnxFile(onnxFile: string): string {
	const clean = onnxFile.replaceAll("\\", "/").replace(/^\/+/, "");
	if (!QUANTIZED_ONNX_RE.test(clean)) {
		throw new Error(
			`Local embedding requires a q8 quantized ONNX file (e.g. onnx/model_quantized.onnx), got: ${onnxFile}`,
		);
	}
	return clean;
}

/**
 * Applies model-specific query/passage prefix idempotently (e.g. `"query: "` / `"passage: "` for E5).
 * Existing matching prefix is not duplicated.
 */
export function applyEmbeddingRolePrefix(
	text: string,
	role: LocalEmbeddingRole,
	manifest: Pick<LocalEmbedModelManifest, "prefixes"> = MULTILINGUAL_E5_SMALL_MANIFEST,
): string {
	const prefix = manifest.prefixes[role] ?? "";
	if (!prefix) return text;
	return text.startsWith(prefix) ? text : `${prefix}${text}`;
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
	const cleanPath = hfPath.replace(/^\/+/, "");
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
	let diskBytes = 0;
	const missing: string[] = [];
	for (const file of manifest.files) {
		const size = await fileSizeIfExists(join(resolved, file.relPath));
		if (size > 0) diskBytes += size;
		else missing.push(file.relPath);
	}
	return missing.length === 0 ? { ok: true, diskBytes } : { ok: false, missing };
}

/** Verifies downloaded embedding artifact sizes and SHA-256 digests before atomic swap. */
export async function verifyEmbedDownloadTasks(
	tasks: readonly LayaDownloadTask[],
	doneBytes: number,
	push: (stage: LocalLayaInstallStage, bytes: number, file?: string, force?: boolean) => Promise<void>,
): Promise<void> {
	for (const task of tasks) {
		await push("verifying", doneBytes, task.label, true);
		const { sha256, bytes } = await computeFileSha256(task.destPath);
		if (bytes <= 0) throw new Error(`Downloaded empty file for ${task.label}`);
		if (task.expectedBytes > 0 && bytes !== task.expectedBytes)
			throw new Error(`Size mismatch for ${task.label}: expected ${task.expectedBytes}, got ${bytes}`);
		if (task.expectedSha256 && sha256 !== task.expectedSha256.toLowerCase())
			throw new Error(`SHA-256 mismatch for ${task.label}`);
	}
}
