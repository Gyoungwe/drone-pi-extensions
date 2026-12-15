import { realpathSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, parse, resolve } from "node:path";
import { canonicalWorkspaceId } from "@gyoungwe/node-runtime/path-safety";
import { isSensitivePath } from "@gyoungwe/node-runtime/sensitive-path";

export type ExtraSourceDirReason =
	| "empty"
	| "invalid"
	| "not-found"
	| "not-directory"
	| "filesystem-root"
	| "home-root"
	| "sensitive-path";

export interface ExtraSourceDirDiagnostic {
	readonly raw: string;
	readonly reason: ExtraSourceDirReason;
}

export interface ExtraSourceDirsResolution {
	readonly dirs: string[];
	readonly diagnostics: ExtraSourceDirDiagnostic[];
}

function normalizePosixLower(pathValue: string): string {
	return pathValue.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
}

function nativeRealpathSync(targetPath: string): string {
	return typeof realpathSync.native === "function"
		? realpathSync.native(targetPath)
		: realpathSync(targetPath);
}

/**
 * Resolves symlinks and, on macOS/Windows case-insensitive volumes, normalizes to the
 * canonical on-disk casing via `node:fs/promises` `realpath` (backed by native realpath).
 */
export async function nativeRealpath(targetPath: string): Promise<string> {
	return realpath(targetPath);
}

export function safeRealpathSync(targetPath: string): string {
	const resolved = resolve(targetPath);
	try {
		return nativeRealpathSync(resolved);
	} catch {
		return resolved;
	}
}

export function expandTilde(rawPath: string, homeDir = homedir()): string {
	if (rawPath === "~") return homeDir;
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return join(homeDir, rawPath.slice(2));
	return rawPath;
}

export function isFilesystemRoot(resolvedPath: string): boolean {
	const parsed = parse(resolvedPath);
	return parsed.root !== "" && resolvedPath === parsed.root;
}

function isWithinNormalized(target: string, root: string): boolean {
	return target === root || target.startsWith(`${root}/`);
}

function isPiDir(realPath: string, homePath: string): boolean {
	const target = normalizePosixLower(realPath);
	const piRoot = `${normalizePosixLower(homePath)}/.pi`;
	return isWithinNormalized(target, piRoot);
}

/**
 * Blocks OS/credential paths (`isSensitivePath`) plus `~/.pi` and any of its
 * subdirectories (including `~/.pi/agent`).
 */
export function isSensitiveSourcePath(realPath: string, customHome?: string): boolean {
	const rawHome = resolve(customHome ?? homedir());
	const canonicalHome = safeRealpathSync(rawHome);
	return (
		isSensitivePath(realPath, canonicalHome) ||
		isSensitivePath(realPath, rawHome) ||
		isPiDir(realPath, canonicalHome) ||
		isPiDir(realPath, rawHome)
	);
}

function isHomeRoot(realPath: string, rawHome: string, canonicalHome: string): boolean {
	const target = normalizePosixLower(realPath);
	return target === normalizePosixLower(canonicalHome) || target === normalizePosixLower(rawHome);
}

function collectRawEntries(settingsValue: unknown, envValue: string | undefined): string[] {
	const entries: string[] = [];
	if (Array.isArray(settingsValue)) {
		for (const item of settingsValue) {
			if (typeof item === "string") entries.push(item);
		}
	}
	if (typeof envValue === "string" && envValue.length > 0) {
		for (const item of envValue.split(delimiter)) entries.push(item);
	}
	return entries;
}

function validateExtraDir(
	raw: string,
	rawHome: string,
	canonicalHome: string,
): { ok: true; realDir: string } | { ok: false; reason: ExtraSourceDirReason } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, reason: "empty" };
	if (trimmed.includes("\0")) return { ok: false, reason: "invalid" };
	const expanded = expandTilde(trimmed, rawHome);
	if (!isAbsolute(expanded)) return { ok: false, reason: "invalid" };

	let realDir: string;
	try {
		realDir = nativeRealpathSync(expanded);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		return { ok: false, reason: code === "ENOENT" || code === "ENOTDIR" ? "not-found" : "invalid" };
	}

	try {
		if (!statSync(realDir).isDirectory()) return { ok: false, reason: "not-directory" };
	} catch {
		return { ok: false, reason: "invalid" };
	}

	if (isFilesystemRoot(realDir)) return { ok: false, reason: "filesystem-root" };
	if (isHomeRoot(realDir, rawHome, canonicalHome)) return { ok: false, reason: "home-root" };
	if (isSensitiveSourcePath(realDir, canonicalHome) || isSensitiveSourcePath(realDir, rawHome)) {
		return { ok: false, reason: "sensitive-path" };
	}
	return { ok: true, realDir };
}

/**
 * Merges `pi-research.extraSourceDirs` and `PI_RESEARCH_EXTRA_SOURCE_DIRS`, expanding `~`,
 * canonicalizing via `realpathSync`, deduplicating, and dropping missing/sensitive directories
 * without throwing.
 */
export function resolveExtraSourceDirs(
	settingsValue: unknown,
	envValue: string | undefined,
	homeDir = homedir(),
): ExtraSourceDirsResolution {
	const rawHome = resolve(homeDir);
	const canonicalHome = safeRealpathSync(rawHome);
	const dirs: string[] = [];
	const diagnostics: ExtraSourceDirDiagnostic[] = [];
	const seen = new Set<string>();

	for (const raw of collectRawEntries(settingsValue, envValue)) {
		const checked = validateExtraDir(raw, rawHome, canonicalHome);
		if (!checked.ok) {
			diagnostics.push({ raw, reason: checked.reason });
			continue;
		}
		const key = canonicalWorkspaceId(checked.realDir);
		if (seen.has(key)) continue;
		seen.add(key);
		dirs.push(checked.realDir);
	}
	return { dirs, diagnostics };
}
