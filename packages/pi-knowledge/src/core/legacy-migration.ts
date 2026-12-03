import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const MARKER = "legacy-migrated.json";

function errorCode(error: unknown): unknown {
	return error && typeof error === "object" && "code" in error
		? (error as { code?: unknown }).code
		: undefined;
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
	for (const name of entries)
		await cp(join(legacyStateDir, name), join(dataDir, name), {
			recursive: true,
			force: false,
			errorOnExist: false,
		});
	const marker = { v: 1, from: legacyStateDir, at: new Date().toISOString() };
	try {
		await writeFile(join(dataDir, MARKER), `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
	} catch (error) {
		// A concurrent Pi process finished the same copy first.
		if (errorCode(error) !== "EEXIST") throw error;
	}
	return { status: "migrated", copied: entries };
}
