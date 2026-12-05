/**
 * Trusted-workspace path containment, atomic write with read-back verification,
 * streaming file hashing, and HTTP Range resumable file download with MD5 check.
 */

import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { fetchOmicsGuarded, type OmicsAssertUrl } from "./omics-url-guard.js";

export type { OmicsAssertUrl } from "./omics-url-guard.js";
export {
	ALLOWED_OMICS_DOMAINS,
	assertSafeOmicsUrl,
	fetchOmicsGuarded,
	isPublicOmicsIp,
	makeTextCaller,
} from "./omics-url-guard.js";

export interface OmicsFetchContextLike {
	cwd?: string;
	isProjectTrusted?: () => boolean;
}

export const DEFAULT_MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB

function isInsideRoot(rootReal: string, candidate: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}${sep}`);
}

export function assertTrustedWorkspace(ctx: OmicsFetchContextLike | undefined): string {
	if (ctx?.isProjectTrusted?.() !== true) {
		throw new Error("omics_fetch requires a trusted project workspace before writing files");
	}
	if (!ctx.cwd?.trim()) throw new Error("omics_fetch requires a workspace cwd");
	return ctx.cwd;
}

export async function assertNoSymlinkPath(filePath: string): Promise<void> {
	const info = await lstat(filePath).catch((err: NodeJS.ErrnoException) => {
		if (err.code === "ENOENT") return null;
		throw err;
	});
	if (info?.isSymbolicLink()) {
		throw new Error(`Refusing to read or write symlink path inside workspace: ${basename(filePath)}`);
	}
}

export async function resolveSafeOutputDir(cwd: string, outputDir: string): Promise<string> {
	const trimmed = outputDir.trim();
	if (!trimmed || /[\0\r\n]/u.test(trimmed)) {
		throw new Error("Invalid outputDir: must be a non-empty relative or workspace path");
	}
	const rootReal = await realpath(cwd);
	const target = resolve(rootReal, trimmed);
	if (!isInsideRoot(rootReal, target)) {
		throw new Error(`outputDir escapes trusted workspace: ${outputDir}`);
	}
	let cursor = target;
	while (true) {
		try {
			const existingReal = await realpath(cursor);
			if (!isInsideRoot(rootReal, existingReal)) {
				throw new Error(`outputDir resolves outside trusted workspace via symlink: ${outputDir}`);
			}
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const linkInfo = await lstat(cursor).catch(() => null);
			if (linkInfo?.isSymbolicLink()) {
				throw new Error(`outputDir resolves outside trusted workspace via symlink: ${outputDir}`);
			}
			const parent = dirname(cursor);
			if (parent === cursor) break;
			cursor = parent;
		}
	}
	await mkdir(target, { recursive: true });
	const finalReal = await realpath(target);
	if (!isInsideRoot(rootReal, finalReal)) {
		throw new Error(`outputDir escaped trusted workspace after creation: ${outputDir}`);
	}
	return finalReal;
}

export async function atomicWriteVerified(filePath: string, content: string): Promise<void> {
	await assertNoSymlinkPath(filePath);
	const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	try {
		await writeFile(tmpPath, content, "utf8");
		await rename(tmpPath, filePath);
	} catch (error) {
		await rm(tmpPath, { force: true }).catch(() => undefined);
		throw error;
	}
	const readBack = await readFile(filePath, "utf8");
	if (readBack !== content) throw new Error(`Read-back verification failed for ${filePath}`);
}

export async function hashFile(
	filePath: string,
	algorithm: "md5" | "sha256",
): Promise<{ digest: string; bytes: number }> {
	const hash = createHash(algorithm);
	let bytes = 0;
	await new Promise<void>((resolvePromise, reject) => {
		const stream = createReadStream(filePath);
		stream.on("data", (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			bytes += buf.byteLength;
			hash.update(buf);
		});
		stream.on("error", reject);
		stream.on("end", resolvePromise);
	});
	return { digest: hash.digest("hex"), bytes };
}

export async function streamBodyToFile(
	body: ReadableStream<Uint8Array> | null,
	destPath: string,
	flags: "w" | "a",
	options: { hashAlgo?: "sha256"; maxBytes?: number; initialBytes?: number } = {},
): Promise<{ bytes: number; digest?: string; head: Buffer }> {
	if (!body) throw new Error(`Empty response body while downloading ${basename(destPath)}`);
	await assertNoSymlinkPath(destPath);
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
	const initialBytes = options.initialBytes ?? 0;
	const reader = body.getReader();
	const writer = createWriteStream(destPath, { flags });
	let writerError: Error | null = null;
	writer.on("error", (err) => {
		writerError = err;
	});
	const hash = options.hashAlgo ? createHash(options.hashAlgo) : null;
	const headChunks: Buffer[] = [];
	let headLen = 0;
	let bytes = 0;
	try {
		while (true) {
			if (writerError) throw writerError;
			const { done, value } = await reader.read();
			if (done) break;
			const buf = Buffer.from(value);
			bytes += buf.byteLength;
			if (initialBytes + bytes > maxBytes) {
				throw new Error(`Download for ${basename(destPath)} exceeded maximum limit of ${maxBytes} bytes`);
			}
			hash?.update(buf);
			if (headLen < 4) {
				const take = buf.subarray(0, 4 - headLen);
				headChunks.push(take);
				headLen += take.byteLength;
			}
			if (!writer.write(buf)) {
				await new Promise<void>((res, rej) => {
					if (writerError) return rej(writerError);
					writer.once("drain", res);
					writer.once("error", rej);
				});
			}
		}
		await new Promise<void>((resolveEnd, rejectEnd) => {
			if (writerError) return rejectEnd(writerError);
			writer.once("error", rejectEnd);
			writer.end(() => resolveEnd());
		});
	} catch (error) {
		await reader.cancel().catch(() => undefined);
		writer.destroy();
		throw error;
	} finally {
		reader.releaseLock();
	}
	return { bytes, digest: hash?.digest("hex"), head: Buffer.concat(headChunks) };
}

async function handleRangeStatus(options: {
	res: Response;
	existingBytes: number;
	partPath: string;
	url: string;
	maxBytes?: number;
}): Promise<boolean> {
	const { res, existingBytes, partPath, url, maxBytes } = options;
	if (res.status === 206 && existingBytes > 0) {
		const contentRange = res.headers.get("content-range");
		if (contentRange && !new RegExp(`^bytes\\s+${existingBytes}-`, "iu").test(contentRange.trim())) {
			await res.body?.cancel().catch(() => undefined);
			throw new Error(`Unexpected Content-Range "${contentRange}" for resume offset ${existingBytes}`);
		}
		await streamBodyToFile(res.body, partPath, "a", { maxBytes, initialBytes: existingBytes });
		return true;
	}
	if (res.status === 200) {
		await streamBodyToFile(res.body, partPath, "w", { maxBytes, initialBytes: 0 });
		return false;
	}
	await res.body?.cancel().catch(() => undefined);
	throw new Error(`Download failed for ${url}: HTTP ${res.status}`);
}

export async function downloadFileWithResume(options: {
	url: string;
	targetPath: string;
	expectedMd5?: string;
	fetchFn: typeof globalThis.fetch;
	assertUrl?: OmicsAssertUrl;
	allowedHosts?: readonly string[];
	maxBytes?: number;
	signal?: AbortSignal;
}): Promise<{ bytes: number; md5: string; resumed: boolean; skipped: boolean }> {
	const { url, targetPath, expectedMd5, fetchFn, assertUrl, allowedHosts, maxBytes, signal } = options;
	const partPath = `${targetPath}.part`;
	await assertNoSymlinkPath(targetPath);
	await assertNoSymlinkPath(partPath);
	const existingTarget = await lstat(targetPath).catch(() => null);
	if (existingTarget?.isFile() && expectedMd5) {
		const current = await hashFile(targetPath, "md5");
		if (current.digest.toLowerCase() === expectedMd5.toLowerCase()) {
			return { bytes: current.bytes, md5: current.digest, resumed: false, skipped: true };
		}
	}
	const partStat = await lstat(partPath).catch(() => null);
	const existingBytes = partStat?.isFile() ? partStat.size : 0;
	const headers: Record<string, string> = { "user-agent": "pi-lab-tools" };
	if (existingBytes > 0) headers.range = `bytes=${existingBytes}-`;

	let res = await fetchOmicsGuarded({ url, headers, fetchFn, assertUrl, allowedHosts, signal });
	if (res.status === 416 && existingBytes > 0) {
		await res.body?.cancel().catch(() => undefined);
		const partial = await hashFile(partPath, "md5");
		if (expectedMd5 && partial.digest.toLowerCase() === expectedMd5.toLowerCase()) {
			await rename(partPath, targetPath);
			return { bytes: partial.bytes, md5: partial.digest, resumed: true, skipped: false };
		}
		await rm(partPath, { force: true });
		res = await fetchOmicsGuarded({
			url,
			headers: { "user-agent": "pi-lab-tools" },
			fetchFn,
			assertUrl,
			allowedHosts,
			signal,
		});
	}
	const resumed = await handleRangeStatus({ res, existingBytes, partPath, url, maxBytes });
	const verified = await hashFile(partPath, "md5");
	if (expectedMd5 && verified.digest.toLowerCase() !== expectedMd5.toLowerCase()) {
		throw new Error(
			`MD5 mismatch for ${basename(targetPath)}: expected ${expectedMd5}, got ${verified.digest}`,
		);
	}
	await rename(partPath, targetPath);
	return { bytes: verified.bytes, md5: verified.digest, resumed, skipped: false };
}
