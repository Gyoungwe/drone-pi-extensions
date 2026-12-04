import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function writeFileAtomic(filePath: string, content: string): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
	try {
		writeFileSync(tmpPath, content, "utf8");
		renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			rmSync(tmpPath, { force: true });
		} catch {
			// Best-effort cleanup of temp file.
		}
		throw error;
	}
	const readback = readFileSync(filePath, "utf8");
	if (readback !== content) {
		throw new Error(`Atomic write verification failed for ${filePath}`);
	}
}

export function readJsonSafe<T>(filePath: string): T | undefined {
	if (!existsSync(filePath)) return undefined;
	const raw = readFileSync(filePath, "utf8");
	return JSON.parse(raw) as T;
}

export function sha256File(filePath: string): string | undefined {
	if (!existsSync(filePath)) return undefined;
	const bytes = readFileSync(filePath);
	return createHash("sha256").update(bytes).digest("hex");
}
