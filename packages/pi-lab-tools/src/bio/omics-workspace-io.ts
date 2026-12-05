/**
 * Trusted-workspace path containment, atomic write with read-back verification,
 * streaming file hashing, and HTTP Range resumable file download with MD5 check.
 */

import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import type { TextFetcher } from "./omics-manifest.js";

export interface OmicsFetchContextLike {
	cwd?: string;
	isProjectTrusted?: () => boolean;
}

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

export function makeTextCaller(fetchFn: typeof globalThis.fetch, signal?: AbortSignal): TextFetcher {
	return async (url: string) => {
		const res = await fetchFn(url, {
			method: "GET",
			headers: { "user-agent": "pi-lab-tools", accept: "application/json, text/plain, */*" },
			redirect: "follow",
			signal,
		});
		const text = await res.text();
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`${new URL(url).host} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
		}
		return text;
	};
}

export async function streamBodyToFile(
	body: ReadableStream<Uint8Array> | null,
	destPath: string,
	flags: "w" | "a",
	hashAlgo?: "sha256",
): Promise<{ bytes: number; digest?: string; head: Buffer }> {
	if (!body) throw new Error(`Empty response body while downloading ${basename(destPath)}`);
	const reader = body.getReader();
	const writer = createWriteStream(destPath, { flags });
	const hash = hashAlgo ? createHash(hashAlgo) : null;
	const headChunks: Buffer[] = [];
	let headLen = 0;
	let bytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			const buf = Buffer.from(value);
			bytes += buf.byteLength;
			hash?.update(buf);
			if (headLen < 4) {
				const take = buf.subarray(0, 4 - headLen);
				headChunks.push(take);
				headLen += take.byteLength;
			}
			if (!writer.write(buf)) await new Promise<void>((r) => writer.once("drain", r));
		}
		await new Promise<void>((resolveEnd, rejectEnd) => {
			writer.on("error", rejectEnd);
			writer.end(() => resolveEnd());
		});
	} finally {
		reader.releaseLock();
	}
	return { bytes, digest: hash?.digest("hex"), head: Buffer.concat(headChunks) };
}

export async function downloadFileWithResume(options: {
	url: string;
	targetPath: string;
	expectedMd5?: string;
	fetchFn: typeof globalThis.fetch;
	signal?: AbortSignal;
}): Promise<{ bytes: number; md5: string; resumed: boolean; skipped: boolean }> {
	const { url, targetPath, expectedMd5, fetchFn, signal } = options;
	const existingTarget = await stat(targetPath).catch(() => null);
	if (existingTarget?.isFile() && expectedMd5) {
		const current = await hashFile(targetPath, "md5");
		if (current.digest.toLowerCase() === expectedMd5.toLowerCase()) {
			return { bytes: current.bytes, md5: current.digest, resumed: false, skipped: true };
		}
	}
	const partPath = `${targetPath}.part`;
	const partStat = await stat(partPath).catch(() => null);
	const existingBytes = partStat?.isFile() ? partStat.size : 0;
	const headers: Record<string, string> = { "user-agent": "pi-lab-tools" };
	if (existingBytes > 0) headers.range = `bytes=${existingBytes}-`;

	let res = await fetchFn(url, { method: "GET", headers, redirect: "follow", signal });
	let resumed = false;
	if (res.status === 416 && existingBytes > 0) {
		const partial = await hashFile(partPath, "md5");
		if (expectedMd5 && partial.digest.toLowerCase() === expectedMd5.toLowerCase()) {
			await rename(partPath, targetPath);
			return { bytes: partial.bytes, md5: partial.digest, resumed: true, skipped: false };
		}
		await rm(partPath, { force: true });
		res = await fetchFn(url, {
			method: "GET",
			headers: { "user-agent": "pi-lab-tools" },
			redirect: "follow",
			signal,
		});
	}
	if (res.status === 206 && existingBytes > 0) {
		await streamBodyToFile(res.body, partPath, "a");
		resumed = true;
	} else if (res.status === 200) {
		await streamBodyToFile(res.body, partPath, "w");
	} else {
		throw new Error(`Download failed for ${url}: HTTP ${res.status}`);
	}
	const verified = await hashFile(partPath, "md5");
	if (expectedMd5 && verified.digest.toLowerCase() !== expectedMd5.toLowerCase()) {
		throw new Error(
			`MD5 mismatch for ${basename(targetPath)}: expected ${expectedMd5}, got ${verified.digest}`,
		);
	}
	await rename(partPath, targetPath);
	return { bytes: verified.bytes, md5: verified.digest, resumed, skipped: false };
}
