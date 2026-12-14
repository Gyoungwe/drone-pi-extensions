import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { gunzip as gunzipCb } from "node:zlib";
import {
	isZeroTarBlock,
	nextTarBlockOffset,
	readTarNumber,
	readTarString,
	TAR_BLOCK_SIZE,
	verifyTarHeaderChecksum,
} from "@gyoungwe/node-runtime/tar-ustar";

const gunzip = promisify(gunzipCb);
const DEFAULT_MAX_EXTRACT_BYTES = 512 * 1024 * 1024;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

/** PAX record lengths count bytes, so slice the Buffer (not the decoded string) for non-ASCII paths. */
function parsePaxPath(payload: Buffer): string | undefined {
	let cursor = 0;
	while (cursor < payload.length) {
		const sp = payload.indexOf(0x20, cursor);
		if (sp === -1) break;
		const len = Number.parseInt(payload.toString("utf8", cursor, sp), 10);
		if (!Number.isFinite(len) || len <= 0) break;
		const rec = payload.toString("utf8", sp + 1, cursor + len).replace(/\n$/, "");
		if (rec.startsWith("path=")) return rec.slice(5);
		cursor += len;
	}
	return undefined;
}

/** Validates a tar entry path against absolute paths, drive letters, NUL bytes, and `..` traversal. */
export function resolveSafeTarPath(destRoot: string, rawEntryPath: string): string {
	if (!rawEntryPath || rawEntryPath.includes("\0"))
		throw new Error(`Unsafe tar entry path: ${JSON.stringify(rawEntryPath)}`);
	const norm = rawEntryPath.replaceAll("\\", "/").replace(/^\.\//, "");
	if (!norm || norm.startsWith("/") || isAbsolute(norm) || WINDOWS_DRIVE_RE.test(norm)) {
		throw new Error(`Tar entry uses absolute path: ${rawEntryPath}`);
	}
	const segments = norm.split("/").filter(Boolean);
	const root = resolve(destRoot);
	const target = resolve(root, ...segments);
	if (
		segments.length === 0 ||
		segments.some((s) => s === "..") ||
		(target !== root && !target.startsWith(root + sep))
	) {
		throw new Error(`Tar entry escapes target directory: ${rawEntryPath}`);
	}
	return target;
}

function parseTarEntries(tar: Buffer, maxBytes: number) {
	const entries: Array<{ path: string; typeFlag: string; mode: number; data: Buffer }> = [];
	let offset = 0;
	let totalBytes = 0;
	let nextLongPath: string | undefined;
	while (offset + TAR_BLOCK_SIZE <= tar.length) {
		if (isZeroTarBlock(tar, offset)) break;
		if (!verifyTarHeaderChecksum(tar.subarray(offset, offset + TAR_BLOCK_SIZE))) {
			throw new Error("Invalid tar header checksum");
		}
		const name = readTarString(tar, offset, 100);
		const mode = readTarNumber(tar, offset + 100, 8);
		const size = readTarNumber(tar, offset + 124, 12);
		const typeFlag = String.fromCharCode(tar[offset + 156] ?? 0);
		const prefix = readTarString(tar, offset + 345, 155);
		const dataStart = offset + TAR_BLOCK_SIZE;
		if (dataStart + size > tar.length) throw new Error("Truncated tar archive entry");
		const data = tar.subarray(dataStart, dataStart + size);
		offset = nextTarBlockOffset(dataStart, size);
		if (typeFlag === "L") {
			nextLongPath = readTarString(data, 0, data.length);
		} else if (typeFlag === "x") {
			nextLongPath = parsePaxPath(data) ?? nextLongPath;
		} else if (typeFlag !== "g") {
			const fullPath = nextLongPath ?? (prefix ? `${prefix}/${name}` : name);
			nextLongPath = undefined;
			if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5") {
				throw new Error(`Unsupported tar entry type "${typeFlag}" for ${fullPath}`);
			}
			totalBytes += size;
			if (totalBytes > maxBytes) throw new Error(`Tar archive exceeds safety limit of ${maxBytes} bytes`);
			entries.push({ path: fullPath, typeFlag, mode, data });
		}
	}
	return entries;
}

/** Pure-Node `.tgz` extractor with Zip-Slip protection, `0700`/`0600` modes, and zero shell execution. */
export async function extractTarGz(
	archivePath: string,
	destDir: string,
	options: { readonly maxExtractedBytes?: number } = {},
): Promise<void> {
	const maxBytes = options.maxExtractedBytes ?? DEFAULT_MAX_EXTRACT_BYTES;
	const tar = await gunzip(await readFile(archivePath), {
		maxOutputLength: maxBytes + TAR_BLOCK_SIZE * 1024,
	});
	const entries = parseTarEntries(tar, maxBytes);
	const resolvedDest = resolve(destDir);
	await mkdir(resolvedDest, { recursive: true, mode: 0o700 });
	for (const entry of entries) {
		const trimmed = entry.path.replace(/\/+$/, "");
		if (!trimmed || trimmed === ".") continue;
		const target = resolveSafeTarPath(resolvedDest, trimmed);
		await mkdir(entry.typeFlag === "5" ? target : dirname(target), { recursive: true, mode: 0o700 });
		if (entry.typeFlag !== "5") await writeFile(target, entry.data, { mode: 0o600 | (entry.mode & 0o100) });
	}
}

export async function fileSizeIfExists(filePath: string): Promise<number> {
	return stat(filePath).then(
		(s) => (s.isFile() ? s.size : 0),
		() => 0,
	);
}

export async function dirDiskBytes(dirPath: string): Promise<number> {
	try {
		let total = 0;
		for (const e of await readdir(dirPath, { withFileTypes: true })) {
			const full = join(dirPath, e.name);
			total += e.isDirectory() ? await dirDiskBytes(full) : e.isFile() ? (await stat(full)).size : 0;
		}
		return total;
	} catch {
		return 0;
	}
}

export function computeFileSha256(filePath: string): Promise<{ sha256: string; bytes: number }> {
	return new Promise((res, rej) => {
		const hash = createHash("sha256");
		let bytes = 0;
		createReadStream(filePath)
			.on("data", (c: Buffer | string) => {
				const buf = typeof c === "string" ? Buffer.from(c) : c;
				bytes += buf.length;
				hash.update(buf);
			})
			.on("error", rej)
			.on("end", () => res({ sha256: hash.digest("hex"), bytes }));
	});
}

export async function atomicReplaceDir(stagedDir: string, targetDir: string): Promise<void> {
	await mkdir(dirname(targetDir), { recursive: true, mode: 0o700 });
	const backupDir = `${targetDir}.bak-${randomUUID()}`;
	const hadExisting = await rename(targetDir, backupDir).then(
		() => true,
		() => false,
	);
	try {
		await rename(stagedDir, targetDir);
		if (hadExisting) await rm(backupDir, { recursive: true, force: true });
	} catch (error) {
		if (hadExisting) await rename(backupDir, targetDir);
		throw error;
	}
}

/** Validates that a directory contains all 5 required Laya ONNX model & tokenizer files. */
export async function validateLocalLayaModelDir(
	dirPath: string,
): Promise<{ ok: true; diskBytes: number } | { ok: false; missing: readonly string[] }> {
	const resolved = resolve(dirPath);
	const isDir = await stat(resolved).then(
		(s) => s.isDirectory(),
		() => false,
	);
	if (!isDir) return { ok: false, missing: ["<directory-not-found>"] };
	const req = [
		["rl_agent_config.json"],
		["laya.fp16.onnx"],
		["laya.fp16.onnx.data"],
		["tokenizer/tokenizer.json", "tokenizer.json"],
		["tokenizer/tokenizer_config.json", "tokenizer_config.json"],
	];
	let diskBytes = 0;
	const missing: string[] = [];
	for (const g of req) {
		const found =
			(await Promise.all(g.map((r) => fileSizeIfExists(join(resolved, r))))).find((s) => s > 0) ?? 0;
		if (found > 0) diskBytes += found;
		else missing.push(g[0] ?? "");
	}
	return missing.length === 0 ? { ok: true, diskBytes } : { ok: false, missing };
}
