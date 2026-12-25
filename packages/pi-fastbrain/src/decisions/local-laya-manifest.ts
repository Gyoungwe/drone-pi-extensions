import { isIP } from "node:net";

/** Model file entry pinned by exact byte length and SHA-256 digest. */
export interface LocalLayaFileSpec {
	readonly relPath: string;
	readonly hfPath: string;
	readonly githubAssetName: string;
	readonly bytes: number;
	readonly sha256: string;
}

/** Single-platform onnxruntime-node archive entry. */
export interface LocalLayaRuntimeSpec {
	readonly platformKey: SupportedLayaPlatform;
	readonly ortVersion: string;
	readonly filename: string;
	readonly hfPath: string;
	readonly githubAssetName: string;
	readonly bytes: number;
	readonly unpackedBytes: number;
	readonly sha256: string;
}

export interface LocalLayaManifest {
	readonly modelId: string;
	readonly hfRepo: string;
	/** Locked Hugging Face commit revision (updated by L0 release receipt). */
	readonly pinnedRev: string;
	readonly githubRepo: string;
	readonly githubReleaseTag: string;
	readonly files: readonly LocalLayaFileSpec[];
	readonly runtimes: Readonly<Record<SupportedLayaPlatform, LocalLayaRuntimeSpec>>;
}

export type SupportedLayaPlatform = "darwin-arm64" | "win32-x64" | "win32-arm64" | "linux-x64";

export const LOCAL_LAYA_MODEL_ID = "drone-laya-zh-en-v1";
const LOCAL_LAYA_HF_REPO = "YoungweGao/drone-laya-zh-en-onnx";
const LOCAL_LAYA_GITHUB_REPO = "Gyoungwe/drone-models";
const LOCAL_LAYA_GITHUB_TAG = "laya-zh-en-v1";
const LOCAL_LAYA_ORT_VERSION = "1.31.1";

/** Locked Hugging Face commit revision verified by T884-L0. */
const LOCAL_LAYA_PINNED_REV = "b0b7baffed1c4f4e0ad2dc7c291067de8bf8ac67";

const ALLOWED_LAYA_HOSTS: ReadonlySet<string> = new Set([
	"huggingface.co",
	"hf-mirror.com",
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
	"cdn-lfs.hf.co",
	"cdn-lfs-us-1.hf.co",
	"cas-bridge.xethub.hf.co",
]);

const MAX_DNS_HOSTNAME_LENGTH = 253;
const HF_REGIONAL_CDN_HOST_RE =
	/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:cdn|xethub)\.hf\.co$/;
const HF_CDN_LFS_REGION_HOST_RE = /^cdn-lfs-[a-z0-9](?:[a-z0-9-]{0,53}[a-z0-9])?\.hf\.co$/;

/** Locked 5-file metadata for clean-open `drone-laya-zh-en-v1` (zero personal data). */
const LOCAL_LAYA_MODEL_FILES: readonly LocalLayaFileSpec[] = [
	{
		relPath: "laya.fp16.onnx",
		hfPath: "laya.fp16.onnx",
		githubAssetName: "laya.fp16.onnx",
		bytes: 2_578_193,
		sha256: "e022f9e65452bfd610c80a23f1ef76939073a1b625fa6272057dfe7c1850d36e",
	},
	{
		relPath: "laya.fp16.onnx.data",
		hfPath: "laya.fp16.onnx.data",
		githubAssetName: "laya.fp16.onnx.data",
		bytes: 340_801_536,
		sha256: "d985631a29e8be804fc308dd48fd84a1a5181c67a7c7965a917ec41165cbdfd7",
	},
	{
		relPath: "rl_agent_config.json",
		hfPath: "rl_agent_config.json",
		githubAssetName: "rl_agent_config.json",
		bytes: 6_649,
		sha256: "11f21ade088712b976394a1b3b06b96225831bccf1779c0b5a574b90de50419f",
	},
	{
		relPath: "tokenizer/tokenizer.json",
		hfPath: "tokenizer/tokenizer.json",
		githubAssetName: "tokenizer.json",
		bytes: 3_095_648,
		sha256: "8e66df2f69c9a9e754a465d6b6b1245246ba75e952bb21d953a4ee0537873235",
	},
	{
		relPath: "tokenizer/tokenizer_config.json",
		hfPath: "tokenizer/tokenizer_config.json",
		githubAssetName: "tokenizer_config.json",
		bytes: 624,
		sha256: "f2ff584a8f78ac9f3b6fd0afcf9ab310e41c2d445ef628f9ab4b0d594e992b7a",
	},
];

/**
 * Locked single-platform ORT runtime tarballs (`onnxruntime-node@1.31.1`, verified by T884-L0).
 * `darwin-x64` is intentionally excluded (unsupported by ORT 1.31.1).
 */
const LOCAL_LAYA_RUNTIMES: Readonly<Record<SupportedLayaPlatform, LocalLayaRuntimeSpec>> = {
	"darwin-arm64": {
		platformKey: "darwin-arm64",
		ortVersion: LOCAL_LAYA_ORT_VERSION,
		filename: "ort-runtime-1.31.1-darwin-arm64.tgz",
		hfPath: "runtime/ort-runtime-1.31.1-darwin-arm64.tgz",
		githubAssetName: "ort-runtime-1.31.1-darwin-arm64.tgz",
		bytes: 25_563_503,
		unpackedBytes: 91_487_694,
		sha256: "328b7d509610e7c8c55465322fab639ba212ccae6925b360d2e196fe5b526027",
	},
	"win32-x64": {
		platformKey: "win32-x64",
		ortVersion: LOCAL_LAYA_ORT_VERSION,
		filename: "ort-runtime-1.31.1-win32-x64.tgz",
		hfPath: "runtime/ort-runtime-1.31.1-win32-x64.tgz",
		githubAssetName: "ort-runtime-1.31.1-win32-x64.tgz",
		bytes: 29_135_768,
		unpackedBytes: 69_109_878,
		sha256: "eea964ca2b857471cf6356a2ba3171064c8b6161be28e0305c9287b12537af3b",
	},
	"win32-arm64": {
		platformKey: "win32-arm64",
		ortVersion: LOCAL_LAYA_ORT_VERSION,
		filename: "ort-runtime-1.31.1-win32-arm64.tgz",
		hfPath: "runtime/ort-runtime-1.31.1-win32-arm64.tgz",
		githubAssetName: "ort-runtime-1.31.1-win32-arm64.tgz",
		bytes: 30_090_204,
		unpackedBytes: 74_571_382,
		sha256: "18e5bfe91992c2d9b94e9d30347a567b9b2b2e5bd645c6951c202600783afd0a",
	},
	"linux-x64": {
		platformKey: "linux-x64",
		ortVersion: LOCAL_LAYA_ORT_VERSION,
		filename: "ort-runtime-1.31.1-linux-x64.tgz",
		hfPath: "runtime/ort-runtime-1.31.1-linux-x64.tgz",
		githubAssetName: "ort-runtime-1.31.1-linux-x64.tgz",
		bytes: 18_488_902,
		unpackedBytes: 48_573_478,
		sha256: "5d6b38e0cc4be829b9338c970b95de3d3a4e74dc437ac5c9206cffd532e73dbb",
	},
};

export const LOCAL_LAYA_MANIFEST: LocalLayaManifest = {
	modelId: LOCAL_LAYA_MODEL_ID,
	hfRepo: LOCAL_LAYA_HF_REPO,
	pinnedRev: LOCAL_LAYA_PINNED_REV,
	githubRepo: LOCAL_LAYA_GITHUB_REPO,
	githubReleaseTag: LOCAL_LAYA_GITHUB_TAG,
	files: LOCAL_LAYA_MODEL_FILES,
	runtimes: LOCAL_LAYA_RUNTIMES,
};

const SUPPORTED_PLATFORM_KEYS: ReadonlySet<string> = new Set<SupportedLayaPlatform>([
	"darwin-arm64",
	"win32-x64",
	"win32-arm64",
	"linux-x64",
]);

/** Returns the supported platform key or null (e.g. `darwin-x64` is unsupported). */
export function resolveSupportedLayaPlatform(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): SupportedLayaPlatform | null {
	const key = `${platform}-${arch}`;
	return SUPPORTED_PLATFORM_KEYS.has(key) ? (key as SupportedLayaPlatform) : null;
}

export function isLayaPlatformSupported(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): boolean {
	return resolveSupportedLayaPlatform(platform, arch) !== null;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
	const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
	const lower = bare.toLowerCase();
	if (lower === "localhost" || lower.endsWith(".localhost") || lower === "::1" || lower === "0.0.0.0") {
		return true;
	}
	return isIP(bare) !== 0;
}

/**
 * Strict hostname allowlist for Local Laya / Local Embedding downloads and redirects.
 * Matches exact official hosts plus regional Hugging Face Xet / LFS CDN subdomains.
 */
export function isAllowedLayaHost(host: string): boolean {
	const normalized = host.toLowerCase();
	if (!normalized || normalized.length > MAX_DNS_HOSTNAME_LENGTH) return false;
	if (ALLOWED_LAYA_HOSTS.has(normalized)) return true;
	return HF_REGIONAL_CDN_HOST_RE.test(normalized) || HF_CDN_LFS_REGION_HOST_RE.test(normalized);
}

/**
 * Strict URL allowlist check for Local Laya downloads and HTTP redirects.
 * Allows only HTTPS requests to official Hugging Face / HF Mirror / GitHub release CDN hosts.
 */
export function assertAllowedLayaUrl(input: string | URL): URL {
	const parsed = typeof input === "string" ? new URL(input) : new URL(input.toString());
	if (parsed.protocol !== "https:") {
		throw new Error(`Disallowed Local Laya URL protocol: ${parsed.protocol}`);
	}
	if (parsed.username || parsed.password) {
		throw new Error("Disallowed credentials in Local Laya URL");
	}
	if (parsed.port !== "") {
		throw new Error(`Disallowed non-default port in Local Laya URL: ${parsed.port}`);
	}
	const host = parsed.hostname.toLowerCase();
	if (isPrivateOrLoopbackHost(host) || !isAllowedLayaHost(host)) {
		throw new Error(`Disallowed Local Laya download host: ${host}`);
	}
	return parsed;
}

/**
 * Builds prioritized download URLs:
 * 1) Hugging Face Hub (primary)
 * 2) hf-mirror.com (China mainland fallback)
 * 3) GitHub Releases (tertiary fallback)
 */
export function buildLayaDownloadUrls(
	hfPath: string,
	githubAssetName: string,
	manifest: Pick<
		LocalLayaManifest,
		"hfRepo" | "pinnedRev" | "githubRepo" | "githubReleaseTag"
	> = LOCAL_LAYA_MANIFEST,
): readonly string[] {
	const cleanPath = hfPath.replace(/^\/+/, "");
	const cleanAsset = githubAssetName.replace(/^\/+/, "");
	const urls = [
		`https://huggingface.co/${manifest.hfRepo}/resolve/${manifest.pinnedRev}/${cleanPath}`,
		`https://hf-mirror.com/${manifest.hfRepo}/resolve/${manifest.pinnedRev}/${cleanPath}`,
		`https://github.com/${manifest.githubRepo}/releases/download/${manifest.githubReleaseTag}/${cleanAsset}`,
	];
	for (const url of urls) assertAllowedLayaUrl(url);
	return urls;
}
