import { chmod, mkdir, open, rm } from "node:fs/promises";
import type { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { dirname } from "node:path";
import { type BoundedResponse, followRedirects } from "@gyoungwe/node-runtime/https-download";
import {
	type DnsLookupFn,
	FAKE_IP_CIDR,
	normalizeHostname,
	requestPinnedHttpsStream,
	resolvePinnedAddress,
	stripSensitiveRedirectHeaders,
} from "@gyoungwe/node-runtime/url-guard";
import type { LocalLayaInstallStage } from "../contracts.js";
import { assertAllowedLayaUrl } from "./local-laya-manifest.js";
import { fileSizeIfExists } from "./local-laya-tar.js";

const MAX_REDIRECTS = 10;
const MAX_UNBOUNDED_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;
const LAYA_FAKE_IP_ALLOW_RANGES = [FAKE_IP_CIDR] as const;

/** 仅对含点号的真实域名放行 RFC 2544 TUN Fake-IP（198.18.0.0/15），拒绝直接 IP 字面量与单标签主机名。 */
function allowFakeIpRangesForHostname(rawHostname: string): readonly [typeof FAKE_IP_CIDR] | readonly [] {
	const clean = normalizeHostname(rawHostname);
	return clean && isIP(clean) === 0 && clean.includes(".") ? LAYA_FAKE_IP_ALLOW_RANGES : [];
}

export interface LayaDownloadTask {
	readonly stage: LocalLayaInstallStage;
	readonly label: string;
	readonly urls: readonly string[];
	readonly destPath: string;
	readonly expectedBytes: number;
	readonly expectedSha256: string;
}

export interface LayaDownloadDeps {
	readonly fetch?: typeof fetch;
	readonly validateUrl?: (url: string | URL) => URL;
	readonly lookup?: DnsLookupFn;
	readonly requestImpl?: typeof httpsRequest;
}

function hasProxyEnv(): boolean {
	return Boolean(
		process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy,
	);
}

/** 校验 206 响应的 Content-Range 与已下载偏移及预期总长一致，防止跨镜像拼出脏文件或截断漏回退。 */
function assertValidContentRange(
	header: string | null | undefined,
	existing: number,
	expectedBytes: number,
	label: string,
): void {
	const match = header ? CONTENT_RANGE_RE.exec(header.trim()) : null;
	if (!match) throw new Error(`Missing or invalid Content-Range for ${label}`);
	const start = Number(match[1]);
	const end = Number(match[2]);
	const total = match[3] === "*" ? null : Number(match[3]);
	if (start !== existing || end < start || (total !== null && end >= total)) {
		throw new Error(`Content-Range offset mismatch for ${label}: expected start ${existing}, got ${start}`);
	}
	if (expectedBytes > 0) {
		if (total !== null && total !== expectedBytes) {
			throw new Error(`Content-Range total mismatch for ${label}: expected ${expectedBytes}, got ${total}`);
		}
		if (end !== expectedBytes - 1) {
			throw new Error(
				`Content-Range end mismatch for ${label}: expected end ${expectedBytes - 1}, got ${end}`,
			);
		}
	}
}

async function streamBodyToFile(
	body: ReadableStream<Uint8Array>,
	destPath: string,
	append: boolean,
	initialBytes: number,
	expectedBytes: number,
	label: string,
	signal: AbortSignal,
	onFileBytes: (bytes: number) => void,
): Promise<void> {
	await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
	const handle = await open(destPath, append ? "a" : "w", 0o600);
	const reader = body.getReader();
	const maxBytes = expectedBytes > 0 ? expectedBytes : MAX_UNBOUNDED_DOWNLOAD_BYTES;
	let fileBytes = initialBytes;
	let exceeded = false;
	try {
		while (true) {
			if (signal.aborted) throw new Error("Local Laya installation canceled");
			const { done, value } = await reader.read();
			if (done) break;
			const nextBytes = fileBytes + value.byteLength;
			if (nextBytes > maxBytes) {
				exceeded = true;
				await reader.cancel().catch(() => undefined);
				throw new Error(`Downloaded bytes exceeded expected limit (${maxBytes}) for ${label}`);
			}
			await handle.write(value);
			fileBytes = nextBytes;
			onFileBytes(fileBytes);
		}
	} finally {
		reader.releaseLock();
		await handle.close();
		if (exceeded) await rm(destPath, { force: true }).catch(() => undefined);
	}
	if (expectedBytes > 0 && fileBytes < expectedBytes) {
		throw new Error(`Downloaded bytes truncated (${fileBytes}/${expectedBytes}) for ${label}`);
	}
	await chmod(destPath, 0o600);
}

async function validateMirrorResponse(
	res: Awaited<ReturnType<typeof followRedirects>>["response"],
	startUrl: URL,
	task: LayaDownloadTask,
	existing: number,
	validateUrl: (url: string | URL) => URL,
	onFileBytes: (bytes: number) => void,
): Promise<{ body: ReadableStream<Uint8Array>; append: boolean; initialBytes: number } | null> {
	const resUrl = "url" in res && typeof res.url === "string" ? res.url : "";
	if (resUrl) {
		try {
			validateUrl(resUrl);
		} catch (err) {
			await res.body?.cancel().catch(() => undefined);
			throw err;
		}
	}
	const status = res.status ?? 0;
	if (status === 416) {
		await res.body?.cancel().catch(() => undefined);
		if (task.expectedBytes > 0 && existing === task.expectedBytes) {
			onFileBytes(existing);
			return null;
		}
		await rm(task.destPath, { force: true });
		throw new Error(`HTTP 416 range invalid for ${task.label}; cleared partial file`);
	}
	if ((status !== 200 && status !== 206) || !res.body) {
		await res.body?.cancel().catch(() => undefined);
		throw new Error(`HTTP ${status} from ${startUrl.toString()}`);
	}
	const append = status === 206 && existing > 0;
	if (status === 206) {
		try {
			assertValidContentRange(res.headers?.get("content-range"), existing, task.expectedBytes, task.label);
		} catch (err) {
			await res.body.cancel().catch(() => undefined);
			await rm(task.destPath, { force: true });
			throw err;
		}
	}
	const rawLength = res.headers?.get("content-length");
	const declaredLength = rawLength !== null && rawLength !== undefined ? Number(rawLength) : 0;
	const initialBytes = append ? existing : 0;
	const maxBytes = task.expectedBytes > 0 ? task.expectedBytes : MAX_UNBOUNDED_DOWNLOAD_BYTES;
	if (
		rawLength !== null &&
		rawLength !== undefined &&
		(!Number.isFinite(declaredLength) || declaredLength < 0 || initialBytes + declaredLength > maxBytes)
	) {
		await res.body.cancel().catch(() => undefined);
		await rm(task.destPath, { force: true });
		throw new Error(
			`Declared Content-Length invalid or exceeds expected limit (${maxBytes}) for ${task.label}`,
		);
	}
	return { body: res.body, append, initialBytes };
}

async function fetchPinnedWithRedirects(
	startUrl: URL,
	headers: Record<string, string>,
	validateUrl: (url: string | URL) => URL,
	deps: LayaDownloadDeps,
	signal: AbortSignal,
): Promise<BoundedResponse> {
	let current = startUrl;
	let currentHeaders = { ...headers };
	for (let hop = 0; ; hop += 1) {
		signal.throwIfAborted();
		const pinned = await resolvePinnedAddress(
			current.hostname,
			deps.lookup,
			allowFakeIpRangesForHostname(current.hostname),
		);
		const outcome = await requestPinnedHttpsStream(current, pinned, {
			headers: currentHeaders,
			signal,
			requestImpl: deps.requestImpl,
		});
		if (outcome.kind === "ok") return outcome.response;
		if (!outcome.location || hop >= MAX_REDIRECTS) throw new Error("Download redirect is invalid");
		const nextUrl = validateUrl(new URL(outcome.location, current));
		if (nextUrl.origin !== current.origin) currentHeaders = stripSensitiveRedirectHeaders(currentHeaders);
		current = nextUrl;
	}
}

async function downloadFromMirror(
	rawUrl: string,
	task: LayaDownloadTask,
	deps: LayaDownloadDeps,
	signal: AbortSignal,
	onFileBytes: (bytes: number) => void,
): Promise<void> {
	const validateUrl = deps.validateUrl ?? assertAllowedLayaUrl;
	const startUrl = validateUrl(rawUrl);
	let existing = await fileSizeIfExists(task.destPath);
	if (task.expectedBytes > 0 && existing > task.expectedBytes) {
		await rm(task.destPath, { force: true });
		existing = 0;
	}
	const headers: Record<string, string> = existing > 0 ? { Range: `bytes=${existing}-` } : {};
	const usePinned = Boolean(deps.requestImpl) || (!deps.fetch && !hasProxyEnv());
	let res: BoundedResponse;
	if (usePinned) {
		res = await fetchPinnedWithRedirects(startUrl, headers, validateUrl, deps, signal);
	} else {
		if (deps.lookup) {
			await resolvePinnedAddress(
				startUrl.hostname,
				deps.lookup,
				allowFakeIpRangesForHostname(startUrl.hostname),
			);
		}
		const fetchFn = deps.fetch ?? globalThis.fetch;
		const followed = await followRedirects(startUrl, {
			fetcher: (url, init) => fetchFn(url, init),
			headers,
			signal,
			maxRedirects: MAX_REDIRECTS,
			validateRedirect: async (location, currentUrl) => {
				const next = validateUrl(new URL(location, currentUrl));
				if (deps.lookup) {
					await resolvePinnedAddress(next.hostname, deps.lookup, allowFakeIpRangesForHostname(next.hostname));
				}
				return next;
			},
		});
		res = followed.response;
	}
	const validated = await validateMirrorResponse(res, startUrl, task, existing, validateUrl, onFileBytes);
	if (!validated) return;
	onFileBytes(validated.initialBytes);
	await streamBodyToFile(
		validated.body,
		task.destPath,
		validated.append,
		validated.initialBytes,
		task.expectedBytes,
		task.label,
		signal,
		onFileBytes,
	);
}

/** 逐跳校验重定向 + 字节上限 + Content-Range 校验的多镜像下载器。 */
export async function downloadWithFallback(
	deps: LayaDownloadDeps,
	task: LayaDownloadTask,
	signal: AbortSignal,
	onFileBytes: (bytes: number) => void,
): Promise<void> {
	const errors: string[] = [];
	const abortErr = () => new Error("Local Laya installation canceled");
	for (const rawUrl of task.urls) {
		if (signal.aborted) throw abortErr();
		try {
			await downloadFromMirror(rawUrl, task, deps, signal, onFileBytes);
			return;
		} catch (error) {
			if (signal.aborted) throw abortErr();
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}
	throw new Error(`All download mirrors failed for ${task.label}: ${errors.join("; ")}`);
}
