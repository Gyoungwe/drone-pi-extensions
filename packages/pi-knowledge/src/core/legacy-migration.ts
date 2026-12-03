import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MARKER = "legacy-migrated.json";

function errorCode(error: unknown): unknown {
	return error && typeof error === "object" && "code" in error
		? (error as { code?: unknown }).code
		: undefined;
}

interface Staging {
	readonly dir: string;
	count: number;
}

/**
 * Copy the files of `from` that `to` lacks, never leaving a partial file in place: each file is
 * copied into the staging directory and then hard-linked to its target, which is atomic and keeps
 * a file that already exists. A cut mid-copy loses only the staging copy, so the retry still finds
 * the target missing. Symlinks and special files are not followed (Drone state never had any).
 */
async function copyMissing(from: string, to: string, staging: Staging, keep: (name: string) => boolean) {
	await mkdir(to, { recursive: true, mode: 0o700 });
	for (const entry of await readdir(from, { withFileTypes: true })) {
		if (!keep(entry.name)) continue;
		const [source, target] = [join(from, entry.name), join(to, entry.name)];
		if (entry.isDirectory()) await copyMissing(source, target, staging, () => true);
		if (!entry.isFile()) continue;
		const staged = join(staging.dir, String(staging.count++));
		await copyFile(source, staged);
		try {
			await link(staged, target);
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
		}
	}
}

/**
 * Copy the old Drone application-state directory (DRONE_KNOWLEDGE_DIR) into the package data
 * directory once. binding.json is not copied: the Vault now comes from `pi-knowledge.dir`.
 * Files already in the data directory win. Remove in pi-knowledge 2.0 together with the legacy name.
 */
export async function migrateLegacyState(
	legacyStateDir: string,
	dataDir: string,
): Promise<{ status: "migrated" | "already-migrated" | "no-legacy-state"; copied: string[] }> {
	let entries: string[];
	try {
		entries = (await readdir(legacyStateDir)).filter(
			(name) => name !== "binding.json" && !name.endsWith(".tmp"),
		);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { status: "no-legacy-state", copied: [] };
		throw error;
	}
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	try {
		await readFile(join(dataDir, MARKER));
		return { status: "already-migrated", copied: [] };
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	// Copy first, mark after: an interrupted copy is retried next start (existing files still win).
	// A crash can leave a stray `.legacy-migration-*` staging directory; nothing reads it.
	const staging = { dir: await mkdtemp(join(dataDir, ".legacy-migration-")), count: 0 };
	try {
		await copyMissing(legacyStateDir, dataDir, staging, (name) => entries.includes(name));
	} finally {
		await rm(staging.dir, { recursive: true, force: true });
	}
	const marker = { v: 1, from: legacyStateDir, at: new Date().toISOString() };
	try {
		await writeFile(join(dataDir, MARKER), `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
	} catch (error) {
		// A concurrent Pi process finished the same copy first.
		if (errorCode(error) !== "EEXIST") throw error;
	}
	return { status: "migrated", copied: entries };
}
