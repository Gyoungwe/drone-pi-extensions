import { createHash } from "node:crypto";
import { endpointHostScope } from "./endpoint-host-scope.js";

export type SemanticProvider = "none" | "local" | "ollama" | "openai-compatible";

export const LOCAL_SEMANTIC_DEFAULT_MODEL = "__local__";
export const LOCAL_SEMANTIC_DEFAULT_DIMENSION = 384;

export interface SemanticConfig {
	enabled: boolean;
	provider: SemanticProvider;
	baseUrl: string;
	model: string;
	credentialEnv: string;
	remoteConsent: boolean;
	dimension?: number;
	timeoutMs?: number;
	chunkChars?: number;
	minSimilarity?: number;
}

export interface SemanticSettings extends SemanticConfig {
	version: 1;
	revision: number;
	updatedAt: string;
}

export interface SemanticSettingsApi {
	readSemanticSettings(vaultId: string): Promise<SemanticSettings>;
}

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const CONFIG_KEYS = new Set([
	"enabled",
	"provider",
	"baseUrl",
	"model",
	"credentialEnv",
	"remoteConsent",
	"dimension",
	"timeoutMs",
	"chunkChars",
	"minSimilarity",
]);

function validateLocalSemanticConfig(
	input: Partial<SemanticConfig>,
	enabled: boolean,
	trimmedBase: string,
	trimmedModel: string,
	trimmedCredential: string,
	dimension: number | undefined,
): SemanticConfig {
	if (input.remoteConsent === true) throw new Error("remoteConsent is not valid for the local provider");
	if (trimmedCredential && !ENV_NAME.test(trimmedCredential))
		throw new Error("credentialEnv must be a valid environment variable name");
	let normalizedBase = "";
	if (trimmedBase) {
		if (trimmedBase.length > 500) throw new Error("Semantic provider base URL is invalid");
		let url: URL;
		try {
			url = new URL(trimmedBase);
		} catch {
			throw new Error("Semantic provider base URL is invalid");
		}
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
			throw new Error("Semantic provider URL must be plain http(s) without credentials, query, or fragment");
		if (endpointHostScope(trimmedBase) !== "loopback")
			throw new Error("Local semantic provider only allows loopback base URLs");
		normalizedBase = url.toString().replace(/\/+$/, "");
	}
	const model = trimmedModel || LOCAL_SEMANTIC_DEFAULT_MODEL;
	if (model.length > 200) throw new Error("Semantic provider model is invalid");
	return {
		enabled,
		provider: "local",
		baseUrl: normalizedBase,
		model,
		credentialEnv: trimmedCredential,
		remoteConsent: false,
		dimension: dimension ?? LOCAL_SEMANTIC_DEFAULT_DIMENSION,
		timeoutMs: input.timeoutMs ?? 10_000,
		chunkChars: input.chunkChars ?? 1200,
		minSimilarity: input.minSimilarity ?? 0.45,
	};
}

/** Sole semantic config validator: settings reads and provider requests both go through it. */
export function validateSemanticConfig(input: Partial<SemanticConfig> = {}): SemanticConfig {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new Error("Semantic settings must be an object");
	for (const key of Object.keys(input))
		if (!CONFIG_KEYS.has(key)) throw new Error(`Unknown semantic setting: ${key}`);
	if (input.enabled !== undefined && typeof input.enabled !== "boolean")
		throw new Error("enabled must be boolean");
	if (input.provider !== undefined && typeof input.provider !== "string")
		throw new Error("provider must be a string");
	const inferredLocal =
		input.provider === undefined &&
		typeof input.model === "string" &&
		(input.model.trim() === LOCAL_SEMANTIC_DEFAULT_MODEL || input.model.trim().startsWith("local:"));
	const provider = input.provider ?? (inferredLocal ? "local" : "none");
	if (!["none", "local", "ollama", "openai-compatible"].includes(provider))
		throw new Error("Unknown semantic provider");
	if (input.remoteConsent !== undefined && typeof input.remoteConsent !== "boolean")
		throw new Error("remoteConsent must be boolean");
	if (
		input.dimension !== undefined &&
		(!Number.isInteger(input.dimension) || input.dimension < 1 || input.dimension > 16_384)
	)
		throw new Error("dimension must be an integer between 1 and 16384");
	if (
		input.timeoutMs !== undefined &&
		(!Number.isInteger(input.timeoutMs) || input.timeoutMs < 500 || input.timeoutMs > 30_000)
	)
		throw new Error("timeoutMs must be an integer between 500 and 30000");
	if (
		input.chunkChars !== undefined &&
		(!Number.isInteger(input.chunkChars) || input.chunkChars < 256 || input.chunkChars > 8_000)
	)
		throw new Error("chunkChars must be an integer between 256 and 8000");
	if (
		input.minSimilarity !== undefined &&
		(typeof input.minSimilarity !== "number" ||
			!Number.isFinite(input.minSimilarity) ||
			input.minSimilarity < 0 ||
			input.minSimilarity > 1)
	)
		throw new Error("minSimilarity must be a finite number between 0 and 1");
	const enabled = input.enabled ?? provider !== "none";
	const baseUrl = input.baseUrl === undefined ? "" : input.baseUrl;
	const model = input.model === undefined ? "" : input.model;
	const credentialEnv =
		input.credentialEnv === undefined || input.credentialEnv === null ? "" : input.credentialEnv;
	if (typeof baseUrl !== "string" || typeof model !== "string" || typeof credentialEnv !== "string")
		throw new Error("Semantic provider fields must be strings");
	const trimmedBase = baseUrl.trim();
	const trimmedModel = model.trim();
	const trimmedCredential = credentialEnv.trim();
	if (provider === "none") {
		if (enabled) throw new Error("The none provider cannot be enabled");
		if (input.remoteConsent === true) throw new Error("remoteConsent is not valid for the none provider");
		return {
			enabled: false,
			provider: "none",
			baseUrl: "",
			model: "",
			credentialEnv: "",
			remoteConsent: false,
		};
	}
	if (provider === "local") {
		return validateLocalSemanticConfig(
			input,
			enabled,
			trimmedBase,
			trimmedModel,
			trimmedCredential,
			input.dimension,
		);
	}
	if (!enabled && !trimmedBase && !trimmedModel)
		return {
			enabled: false,
			provider,
			baseUrl: "",
			model: "",
			credentialEnv: trimmedCredential,
			remoteConsent: input.remoteConsent === true,
			...(input.dimension !== undefined ? { dimension: input.dimension } : {}),
			timeoutMs: input.timeoutMs ?? 10_000,
			chunkChars: input.chunkChars ?? 1200,
			minSimilarity: input.minSimilarity ?? 0.45,
		};
	if (!trimmedBase || trimmedBase.length > 500 || !trimmedModel || trimmedModel.length > 200)
		throw new Error("Semantic provider base URL and model are required");
	if (trimmedCredential && !ENV_NAME.test(trimmedCredential))
		throw new Error("credentialEnv must be a valid environment variable name");
	let url: URL;
	try {
		url = new URL(trimmedBase);
	} catch {
		throw new Error("Semantic provider base URL is invalid");
	}
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
		throw new Error("Semantic provider URL must be plain http(s) without credentials, query, or fragment");
	const remote = endpointHostScope(trimmedBase) === "remote";
	if (remote && url.protocol === "http:") throw new Error("Remote semantic providers require HTTPS");
	if (remote && input.remoteConsent !== true)
		throw new Error("Remote semantic provider requires explicit remoteConsent");
	if (remote && !trimmedCredential)
		throw new Error("Remote semantic providers require a credential environment variable");
	return {
		enabled,
		provider,
		baseUrl: url.toString().replace(/\/+$/, ""),
		model: trimmedModel,
		credentialEnv: trimmedCredential,
		remoteConsent: input.remoteConsent === true,
		...(input.dimension !== undefined ? { dimension: input.dimension } : {}),
		timeoutMs: input.timeoutMs ?? 10_000,
		chunkChars: input.chunkChars ?? 1200,
		minSimilarity: input.minSimilarity ?? 0.45,
	};
}

/** Epoch timestamp: settings carry no edit time, and a stable value keeps embeddings comparable. */
const SETTINGS_TIME = new Date(0).toISOString();

/**
 * Semantic search reads `pi-knowledge.semantic` (one config for every Vault). Missing settings are
 * revision 0 (disabled); otherwise the revision is a digest, so any edit invalidates old vectors.
 */
export function createSemanticSettingsApi(semantic: () => unknown): SemanticSettingsApi {
	return {
		async readSemanticSettings() {
			const value = semantic();
			if (value === undefined || value === null)
				return { version: 1, revision: 0, ...validateSemanticConfig({}), updatedAt: SETTINGS_TIME };
			if (typeof value !== "object" || Array.isArray(value))
				throw new Error("pi-knowledge.semantic must be an object");
			const config = validateSemanticConfig(value as Partial<SemanticConfig>);
			const digest = createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 12);
			return { version: 1, revision: Number.parseInt(digest, 16) + 1, ...config, updatedAt: SETTINGS_TIME };
		},
	};
}
