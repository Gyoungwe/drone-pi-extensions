import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertNoSymlinkEscape, assertNoSymlinkSegments } from "@gyoungwe/node-runtime/path-safety";
import { assertSafeBundleRelativePath, assertUniqueBundlePaths } from "./content-scan.js";
import { isPathInside, isValidSlug, sha256Text } from "./frontmatter.js";
import { readLocalRegularFileNoFollow } from "./import-source.js";

export const DRONE_SOURCE_LOCK_FILENAME = ".drone-source.json";

export interface SourceLockFileEntry {
	path: string;
	sha256: string;
	sizeBytes: number;
}

export interface DroneSourceLockV1 {
	version: 1;
	sourceRepo?: string;
	sourceUrl: string;
	ref?: string;
	commitSha?: string;
	importedAt: string;
	scannedAt: string;
	hasScripts: boolean;
	requiresScriptApproval: true;
	license?: string;
	files: SourceLockFileEntry[];
}

export interface BundleInstallFile {
	relativePath: string;
	content: Buffer;
	sha256: string;
	sizeBytes: number;
}

export interface AtomicBundleInstallOptions {
	baseRoot: string;
	skillsRoot: string;
	slug: string;
	files: readonly BundleInstallFile[];
	lock: DroneSourceLockV1;
	overwrite?: boolean;
}

export interface AtomicBundleInstallResult {
	skillDir: string;
	skillFilePath: string;
	sourceLockPath: string;
}

export function computeBundleDigest(files: ReadonlyArray<{ relativePath: string; sha256: string }>): string {
	if (files.length === 1 && files[0]?.relativePath === "SKILL.md") {
		return files[0].sha256;
	}
	const manifest = [...files]
		.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
		.map((entry) => `${entry.relativePath}:${entry.sha256}`)
		.join("\n");
	return sha256Text(manifest);
}

export function buildDroneSourceLock(params: {
	sourceRepo?: string;
	sourceUrl: string;
	ref?: string;
	commitSha?: string;
	importedAt?: string;
	scannedAt: string;
	hasScripts: boolean;
	license?: string;
	files: ReadonlyArray<{ relativePath: string; sha256: string; sizeBytes: number }>;
}): DroneSourceLockV1 {
	const files: SourceLockFileEntry[] = [...params.files]
		.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
		.map((file) => ({
			path: file.relativePath,
			sha256: file.sha256,
			sizeBytes: file.sizeBytes,
		}));
	return {
		version: 1,
		...(params.sourceRepo ? { sourceRepo: params.sourceRepo } : {}),
		sourceUrl: params.sourceUrl,
		...(params.ref ? { ref: params.ref } : {}),
		...(params.commitSha ? { commitSha: params.commitSha } : {}),
		importedAt: params.importedAt ?? new Date().toISOString(),
		scannedAt: params.scannedAt,
		hasScripts: params.hasScripts,
		requiresScriptApproval: true,
		...(params.license ? { license: params.license } : {}),
		files,
	};
}

async function lstatOrNull(targetPath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
	try {
		return await lstat(targetPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export async function readDroneSourceLock(skillDir: string): Promise<DroneSourceLockV1 | undefined> {
	const lockPath = join(resolve(skillDir), DRONE_SOURCE_LOCK_FILENAME);
	const info = await lstatOrNull(lockPath);
	if (!info) return undefined;
	if (info.isSymbolicLink()) {
		throw new Error(`Refused symlink source lock file: ${lockPath}`);
	}
	if (!info.isFile()) {
		throw new Error(`Refused non-regular source lock file: ${lockPath}`);
	}
	const parsed = JSON.parse(
		(await readLocalRegularFileNoFollow(lockPath, 1024 * 1024)).toString("utf8"),
	) as Partial<DroneSourceLockV1>;
	if (
		parsed.version !== 1 ||
		typeof parsed.sourceUrl !== "string" ||
		typeof parsed.hasScripts !== "boolean" ||
		parsed.requiresScriptApproval !== true ||
		!Array.isArray(parsed.files)
	) {
		throw new Error(`Invalid .drone-source.json schema at ${lockPath}`);
	}
	return parsed as DroneSourceLockV1;
}

async function assertSafeTargetDir(baseRoot: string, targetPath: string, allowEqual = false): Promise<void> {
	const resolvedBase = resolve(baseRoot);
	const resolvedTarget = resolve(targetPath);
	if (allowEqual && resolvedBase === resolvedTarget) {
		await assertNoSymlinkEscape(resolvedTarget, resolvedBase, "Target path", "allowed root");
		return;
	}
	const rel = relative(resolvedBase, resolvedTarget);
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith(sep) || isAbsolute(rel)) {
		throw new Error(`Target path escapes allowed base root: ${targetPath}`);
	}
	await assertNoSymlinkSegments(resolvedBase, rel.replaceAll("\\", "/"), "target");
	await assertNoSymlinkEscape(resolvedTarget, resolvedBase, "Target path", "allowed root");
}

async function assertTargetAvailableForWrite(
	targetDir: string,
	slug: string,
	overwrite?: boolean,
): Promise<boolean> {
	const info = await lstatOrNull(targetDir);
	if (!info) return false;
	if (info.isSymbolicLink()) {
		throw new Error(`Refused symlink at target skill path: ${targetDir}`);
	}
	if (!overwrite) {
		throw new Error(`Skill "${slug}" already exists at ${targetDir}. Pass overwrite: true to replace.`);
	}
	return true;
}

async function writeAndVerifyStaging(
	stagingDir: string,
	files: readonly BundleInstallFile[],
	lock: DroneSourceLockV1,
): Promise<void> {
	assertUniqueBundlePaths(files.map((file) => file.relativePath));
	await mkdir(stagingDir, { recursive: true, mode: 0o755 });
	for (const file of files) {
		const cleanRel = assertSafeBundleRelativePath(file.relativePath);
		if (cleanRel.toLowerCase() === DRONE_SOURCE_LOCK_FILENAME) {
			throw new Error(`Refused reserved lockfile path inside skill bundle: ${cleanRel}`);
		}
		const dest = resolve(stagingDir, cleanRel);
		if (!isPathInside(stagingDir, dest)) {
			throw new Error(`Staged file escapes staging directory: ${cleanRel}`);
		}
		await assertNoSymlinkSegments(stagingDir, cleanRel, "staged file");
		await mkdir(dirname(dest), { recursive: true, mode: 0o755 });
		await writeFile(dest, file.content, { mode: 0o644 });
		await chmod(dest, 0o644).catch(() => undefined);
		const readBack = await readFile(dest);
		const actualSha = sha256Text(readBack);
		if (actualSha !== file.sha256) {
			throw new Error(`Readback SHA-256 mismatch for ${cleanRel}: expected ${file.sha256}, got ${actualSha}`);
		}
	}
	const lockText = `${JSON.stringify(lock, null, "\t")}\n`;
	const lockPath = join(stagingDir, DRONE_SOURCE_LOCK_FILENAME);
	await writeFile(lockPath, lockText, { encoding: "utf8", mode: 0o644 });
	const lockVerify = sha256Text(await readFile(lockPath, "utf8"));
	if (lockVerify !== sha256Text(lockText)) {
		throw new Error("Readback verification failed for .drone-source.json");
	}
}

export async function installSkillBundleAtomic(
	options: AtomicBundleInstallOptions,
): Promise<AtomicBundleInstallResult> {
	if (!isValidSlug(options.slug)) {
		throw new Error(`Unsafe target skill slug "${options.slug}" rejected.`);
	}
	const baseRoot = resolve(options.baseRoot);
	const skillsRoot = resolve(options.skillsRoot);
	const targetDir = resolve(skillsRoot, options.slug);
	if (!isPathInside(skillsRoot, targetDir) || targetDir === skillsRoot) {
		throw new Error(`Target skill directory escapes skills root: ${targetDir}`);
	}

	await mkdir(baseRoot, { recursive: true });
	await assertSafeTargetDir(baseRoot, skillsRoot, true);
	await mkdir(skillsRoot, { recursive: true });
	await assertSafeTargetDir(baseRoot, targetDir);
	await assertTargetAvailableForWrite(targetDir, options.slug, options.overwrite);

	const stagingDir = join(skillsRoot, `.staging-${options.slug}-${randomUUID()}`);
	const backupDir = join(skillsRoot, `.backup-${options.slug}-${randomUUID()}`);
	let movedToBackup = false;
	let swapped = false;
	try {
		await writeAndVerifyStaging(stagingDir, options.files, options.lock);
		await assertSafeTargetDir(baseRoot, targetDir);
		if (await assertTargetAvailableForWrite(targetDir, options.slug, options.overwrite)) {
			await rename(targetDir, backupDir);
			movedToBackup = true;
		}
		await rename(stagingDir, targetDir);
		swapped = true;
		if (movedToBackup) {
			await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
		}
	} catch (error) {
		await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
		if (movedToBackup && !swapped && !(await lstatOrNull(targetDir)) && (await lstatOrNull(backupDir))) {
			await rename(backupDir, targetDir).catch(() => undefined);
		}
		throw error;
	}

	return {
		skillDir: targetDir,
		skillFilePath: join(targetDir, "SKILL.md"),
		sourceLockPath: join(targetDir, DRONE_SOURCE_LOCK_FILENAME),
	};
}
