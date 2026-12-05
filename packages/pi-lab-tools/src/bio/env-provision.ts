import { access, lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { EnvRecord } from "../contracts.js";
import type { RemoteContextLike } from "../remote-policy.js";
import { loadRegistry, saveRegistry, upsertEnv } from "./env-registry.js";
import { onPath, runWithCode } from "./exec.js";
import { osName } from "./platform.js";

export const ISOLATED_ENVS_DIR = [".drone", "envs"] as const;
export type ProvisionManager = "uv" | "micromamba";

const ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const PACKAGE_SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9._+\-[\],=<>!~:@/]{0,119}$/u;
const CHANNEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const PYTHON_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/u;

export interface ProvisionEnvRequest {
	readonly envName: string;
	readonly manager?: ProvisionManager;
	readonly pythonVersion?: string;
	readonly packages: readonly string[];
	readonly channels?: readonly string[];
	readonly purpose?: string;
}

export type ProvisionRunner = (
	argv: string[],
	options?: { signal?: AbortSignal; timeoutMs?: number },
) => Promise<{ code: number | null; output: string }>;

export type ProvisionConfirmFn = (title: string, message: string) => Promise<boolean>;

export interface ProvisionEnvOptions {
	readonly agentDir: string;
	readonly home?: string;
	readonly platform?: () => string;
	readonly now?: () => string;
	readonly confirm?: ProvisionConfirmFn;
	readonly ctx?: RemoteContextLike;
	readonly runProvision?: ProvisionRunner;
	readonly signal?: AbortSignal;
}

export interface ProvisionEnvResult {
	readonly record: EnvRecord;
	readonly envDir: string;
	readonly interpreterPath: string;
	readonly manager: ProvisionManager;
	readonly commands: readonly (readonly string[])[];
	readonly created: boolean;
}

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

/** Validate and sanitize an isolated environment name (no traversal or flag-like names). */
export function sanitizeEnvName(raw: string): string {
	const name = raw.trim();
	if (!ENV_NAME_RE.test(name) || name.includes("..") || hasControlChars(name)) {
		throw new Error(`Invalid environment name: ${raw}`);
	}
	return name;
}

/** Resolve target prefix strictly inside `~/.drone/envs/<sanitized-envName>`. */
export function resolveIsolatedEnvDir(envName: string, home?: string): string {
	const safeName = sanitizeEnvName(envName);
	const baseHome = resolve(home ?? homedir());
	const envsRoot = resolve(baseHome, ...ISOLATED_ENVS_DIR);
	const target = resolve(envsRoot, safeName);
	const rel = relative(envsRoot, target);
	if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
		throw new Error(`Refusing to provision environment outside ${envsRoot}`);
	}
	return target;
}

function validatePackages(packages: readonly string[]): string[] {
	if (packages.length > 60) throw new Error("Too many packages requested (max 60)");
	return packages.map((pkg) => {
		const trimmed = pkg.trim();
		if (
			!trimmed ||
			trimmed.startsWith("-") ||
			trimmed.includes("..") ||
			hasControlChars(trimmed) ||
			!PACKAGE_SPEC_RE.test(trimmed)
		) {
			throw new Error(`Invalid package specification: ${pkg}`);
		}
		return trimmed;
	});
}

function validateChannels(channels: readonly string[] | undefined): string[] {
	const list = channels?.length ? channels : ["conda-forge", "bioconda"];
	return list.map((channel) => {
		const trimmed = channel.trim();
		if (!CHANNEL_RE.test(trimmed) || hasControlChars(trimmed)) {
			throw new Error(`Invalid conda channel: ${channel}`);
		}
		return trimmed;
	});
}

function validatePythonVersion(version: string | undefined): string | undefined {
	if (!version) return undefined;
	const trimmed = version.trim();
	if (!PYTHON_VERSION_RE.test(trimmed)) {
		throw new Error(`Invalid pythonVersion: ${version}`);
	}
	return trimmed;
}

function interpreterFor(envDir: string, platform: string): string {
	return platform === "win32" ? join(envDir, "Scripts", "python.exe") : join(envDir, "bin", "python");
}

/** Build deterministic provisioning argv steps for `uv` or `micromamba` inside `~/.drone/envs/`. */
export function buildProvisionPlan(
	request: ProvisionEnvRequest,
	envDir: string,
	platform: string = process.platform,
): {
	manager: ProvisionManager;
	steps: string[][];
	interpreterPath: string;
	packages: string[];
	pythonVersion?: string;
} {
	const manager: ProvisionManager = request.manager ?? "uv";
	if (manager !== "uv" && manager !== "micromamba") {
		throw new Error(`Unsupported provision manager: ${String(manager)} (use "uv" or "micromamba")`);
	}
	const packages = validatePackages(request.packages);
	const pythonVersion = validatePythonVersion(request.pythonVersion);
	const interpreterPath = interpreterFor(envDir, platform);

	if (manager === "uv") {
		const steps: string[][] = [["uv", "venv", envDir, ...(pythonVersion ? ["--python", pythonVersion] : [])]];
		if (packages.length > 0) {
			steps.push(["uv", "pip", "install", "--python", interpreterPath, ...packages]);
		}
		return { manager, steps, interpreterPath, packages, ...(pythonVersion ? { pythonVersion } : {}) };
	}

	const channels = validateChannels(request.channels);
	const channelArgs = channels.flatMap((ch) => ["-c", ch]);
	const specs = [...(pythonVersion ? [`python=${pythonVersion}`] : []), ...packages];
	if (specs.length === 0) specs.push("python");
	const steps: string[][] = [["micromamba", "create", "-y", "-p", envDir, ...channelArgs, ...specs]];
	return { manager, steps, interpreterPath, packages, ...(pythonVersion ? { pythonVersion } : {}) };
}

async function assertNoSymlinkSegment(segment: string, canonicalHome: string, label: string): Promise<void> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(segment);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (info.isSymbolicLink()) {
		throw new Error(`Refusing to follow symlink in isolated environment ${label}: ${segment}`);
	}
	if (!info.isDirectory()) {
		throw new Error(`Isolated environment ${label} must be a directory: ${segment}`);
	}
	const resolved = await realpath(segment);
	const rel = relative(canonicalHome, resolved);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Isolated environment ${label} escapes home directory: ${segment}`);
	}
}

/** Verify no symlink traversal exists along `<home>/.drone/envs/<safeName>`. */
export async function assertIsolatedEnvPathSafe(envName: string, home?: string): Promise<string> {
	const safeName = sanitizeEnvName(envName);
	const baseHome = resolve(home ?? homedir());
	const envDir = resolveIsolatedEnvDir(safeName, baseHome);
	const canonicalHome = await realpath(baseHome).catch(() => baseHome);
	const droneDir = resolve(baseHome, ISOLATED_ENVS_DIR[0]);
	const envsRoot = resolve(baseHome, ...ISOLATED_ENVS_DIR);
	await assertNoSymlinkSegment(droneDir, canonicalHome, "root");
	await assertNoSymlinkSegment(envsRoot, canonicalHome, "directory");
	await assertNoSymlinkSegment(envDir, canonicalHome, "target");
	return envDir;
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await access(target);
		return true;
	} catch {
		return false;
	}
}

async function confirmFirstProvision(
	envDir: string,
	manager: ProvisionManager,
	packages: readonly string[],
	options: ProvisionEnvOptions,
): Promise<void> {
	const title = "Create isolated bioinformatics environment?";
	const pkgSummary = packages.length ? packages.slice(0, 8).join(", ") : "base Python";
	const message = [
		`Create an isolated ${manager} environment at:`,
		`  ${envDir}`,
		`Packages: ${pkgSummary}${packages.length > 8 ? ` (+${packages.length - 8} more)` : ""}`,
		"System Python/R and global conda base will not be modified.",
	].join("\n");

	if (options.confirm) {
		const ok = await options.confirm(title, message);
		if (!ok) throw new Error("Environment provisioning cancelled by user");
		return;
	}
	if (options.ctx?.hasUI && options.ctx.ui?.confirm) {
		const ok = await options.ctx.ui.confirm(title, message);
		if (!ok) throw new Error("Environment provisioning cancelled by user");
		return;
	}
	throw new Error(`Explicit user confirmation is required before creating isolated environment at ${envDir}`);
}

async function defaultProvisionRunner(
	argv: string[],
	options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{ code: number | null; output: string }> {
	const [command, ...args] = argv;
	const full = command ? await onPath(command) : null;
	if (!full) {
		return { code: null, output: `${command ?? "manager"} is not installed on PATH` };
	}
	if (options?.signal?.aborted) {
		throw new Error("Environment provisioning aborted");
	}
	return runWithCode(full, args, options?.timeoutMs ?? 300_000);
}

/**
 * Provision an isolated bioinformatics micro-environment under `~/.drone/envs/<name>`,
 * gating first-time creation behind explicit user confirmation and registering it in `bio-envs.json`.
 */
export async function provisionIsolatedEnv(
	request: ProvisionEnvRequest,
	options: ProvisionEnvOptions,
): Promise<ProvisionEnvResult> {
	const safeName = sanitizeEnvName(request.envName);
	const platform = options.platform?.() ?? process.platform;
	const envDir = await assertIsolatedEnvPathSafe(safeName, options.home);
	const plan = buildProvisionPlan(request, envDir, platform);
	const existed = await pathExists(envDir);

	if (!existed) {
		await confirmFirstProvision(envDir, plan.manager, plan.packages, options);
	}

	const runner = options.runProvision ?? defaultProvisionRunner;
	for (const argv of plan.steps) {
		const res = await runner(argv, { signal: options.signal, timeoutMs: 300_000 });
		if (res.code !== 0) {
			throw new Error(
				`Failed to provision ${safeName} via ${plan.manager} (exit ${res.code ?? "null"}): ${res.output.slice(0, 400)}`,
			);
		}
	}

	const now = (options.now ?? (() => new Date().toISOString()))();
	const record: EnvRecord = {
		name: safeName,
		host: "local",
		manager: plan.manager,
		prefix: envDir,
		tools: { python3: plan.pythonVersion ?? "installed" },
		...(plan.packages.length ? { packages: plan.packages } : {}),
		...(request.purpose ? { purpose: request.purpose } : {}),
		platform: `${osName(platform)} ${process.arch}`,
		createdAt: now,
		verifiedAt: now,
		status: "ok",
	};
	const registry = await loadRegistry(options.agentDir);
	await saveRegistry(options.agentDir, upsertEnv(registry, record));
	return {
		record,
		envDir,
		interpreterPath: plan.interpreterPath,
		manager: plan.manager,
		commands: plan.steps,
		created: !existed,
	};
}
