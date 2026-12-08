import { execFile } from "node:child_process";
import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, parse, resolve } from "node:path";
import { promisify } from "node:util";
import { contained } from "./evidence-sources.js";
import {
	getPdfCliFallbackBridge,
	PDF_RENDER_LIMITS,
	type PdfCliFallbackSpec,
	type PdfPageRenderReply,
	type PdfPageRenderRequest,
	type RenderedPdfPageImage,
} from "./pdf-page-render-contract.js";

const execFileAsync = promisify(execFile);
const CLI_TIMEOUT_MS = 30_000;
const CLI_MAX_BUFFER = PDF_RENDER_LIMITS.maxPageImageBytes * 2;

export type CliCommandRunner = (
	command: string,
	args: readonly string[],
	options: { maxBuffer: number; timeout: number },
) => Promise<{ stdout: Buffer }>;

export type CliRenderResult = Omit<PdfPageRenderReply, symbol>;

type CliSpec = Omit<PdfPageRenderRequest, "reply">;

const defaultRunner: CliCommandRunner = async (command, args, options) => {
	const result = await execFileAsync(command, [...args], {
		encoding: "buffer",
		maxBuffer: options.maxBuffer,
		timeout: options.timeout,
	});
	return { stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout) };
};

function isMissingBinary(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function errorDetail(error: unknown): string {
	const rec = error as { stderr?: Buffer | string; message?: string } | undefined;
	const stderr = Buffer.isBuffer(rec?.stderr)
		? rec.stderr.toString("utf8")
		: typeof rec?.stderr === "string"
			? rec.stderr
			: "";
	return stderr ? `${String(error)} ${stderr}` : String(error);
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
	const numeric = typeof value === "number" && Number.isFinite(value) ? value : fallback;
	return Math.max(min, Math.min(max, numeric));
}

function pngDimensions(buf: Buffer): { width: number; height: number } {
	if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
		return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
	}
	return { width: 0, height: 0 };
}

function jpegDimensions(buf: Buffer): { width: number; height: number } {
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return { width: 0, height: 0 };
	let offset = 2;
	while (offset + 9 < buf.length) {
		if (buf[offset] !== 0xff) {
			offset += 1;
			continue;
		}
		const marker = buf[offset + 1];
		if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
			return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
		}
		if (offset + 3 >= buf.length) break;
		const length = buf.readUInt16BE(offset + 2);
		if (length < 2) break;
		offset += 2 + length;
	}
	return { width: 0, height: 0 };
}

function imageDimensions(buf: Buffer, mimeType: "image/jpeg" | "image/png") {
	return mimeType === "image/png" ? pngDimensions(buf) : jpegDimensions(buf);
}

async function tryPdftoppm(spec: CliSpec, run: CliCommandRunner): Promise<CliRenderResult | null> {
	const pages: RenderedPdfPageImage[] = [];
	const mimeType: "image/jpeg" | "image/png" = spec.format === "png" ? "image/png" : "image/jpeg";
	const qualityPct = Math.round(spec.quality * 100);
	for (const page of spec.pages) {
		const formatArgs = spec.format === "png" ? ["-png"] : ["-jpeg", "-jpegopt", `quality=${qualityPct}`];
		const args = [
			"-f",
			String(page),
			"-l",
			String(page),
			"-singlefile",
			"-r",
			String(spec.dpi),
			"-scale-to",
			String(spec.maxEdgePx),
			...formatArgs,
			"--",
			spec.path,
		];
		try {
			const { stdout } = await run("pdftoppm", args, { maxBuffer: CLI_MAX_BUFFER, timeout: CLI_TIMEOUT_MS });
			if (stdout.length === 0)
				return { v: 1, ok: false, error: `pdftoppm produced empty output for page ${page}` };
			const { width, height } = imageDimensions(stdout, mimeType);
			pages.push({ page, mimeType, data: stdout.toString("base64"), width, height, bytes: stdout.length });
		} catch (error) {
			if (isMissingBinary(error)) return null;
			return { v: 1, ok: false, error: `pdftoppm failed on page ${page}: ${String(error)}` };
		}
	}
	return { v: 1, ok: true, pages };
}

async function tryMutool(spec: CliSpec, run: CliCommandRunner): Promise<CliRenderResult | null> {
	const pages: RenderedPdfPageImage[] = [];
	for (const page of spec.pages) {
		const args = [
			"draw",
			"-F",
			"png",
			"-r",
			String(spec.dpi),
			"-w",
			String(spec.maxEdgePx),
			"-h",
			String(spec.maxEdgePx),
			"-o",
			"-",
			"--",
			spec.path,
			String(page),
		];
		try {
			const { stdout } = await run("mutool", args, { maxBuffer: CLI_MAX_BUFFER, timeout: CLI_TIMEOUT_MS });
			if (stdout.length === 0)
				return { v: 1, ok: false, error: `mutool produced empty output for page ${page}` };
			const { width, height } = pngDimensions(stdout);
			pages.push({
				page,
				mimeType: "image/png",
				data: stdout.toString("base64"),
				width,
				height,
				bytes: stdout.length,
			});
		} catch (error) {
			if (isMissingBinary(error)) return null;
			return { v: 1, ok: false, error: `mutool failed on page ${page}: ${String(error)}` };
		}
	}
	return { v: 1, ok: true, pages };
}

const PYPDFIUM2_SCRIPT = [
	"import base64, io, json, sys",
	"import pypdfium2 as pdfium",
	"pdf_path, dpi, max_edge, fmt, quality = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], int(round(float(sys.argv[5]) * 100))",
	"req_pages = [int(x) for x in sys.argv[6:]]",
	"doc = pdfium.PdfDocument(pdf_path)",
	"total = len(doc)",
	"out = []",
	"for p in req_pages:",
	"    if p < 1 or p > total:",
	"        raise ValueError(f'Page {p} out of range (1..{total})')",
	"    page = doc[p - 1]",
	"    img = page.render(scale=dpi / 72.0).to_pil()",
	"    if max(img.width, img.height) > max_edge:",
	"        img.thumbnail((max_edge, max_edge))",
	"    buf = io.BytesIO()",
	"    if fmt == 'png':",
	"        img.save(buf, format='PNG'); mime = 'image/png'",
	"    else:",
	"        img.convert('RGB').save(buf, format='JPEG', quality=quality); mime = 'image/jpeg'",
	"    raw = buf.getvalue()",
	"    out.append({'page': p, 'mimeType': mime, 'data': base64.b64encode(raw).decode('ascii'), 'width': img.width, 'height': img.height, 'bytes': len(raw)})",
	"print(json.dumps({'totalPages': total, 'pages': out}))",
].join("\n");

async function tryPythonPypdfium2(spec: CliSpec, run: CliCommandRunner): Promise<CliRenderResult | null> {
	const args = [
		"-c",
		PYPDFIUM2_SCRIPT,
		spec.path,
		String(spec.dpi),
		String(spec.maxEdgePx),
		spec.format,
		String(spec.quality),
		...spec.pages.map(String),
	];
	try {
		const { stdout } = await run("python3", args, {
			maxBuffer: PDF_RENDER_LIMITS.maxTotalImageBytes * 2,
			timeout: CLI_TIMEOUT_MS,
		});
		const parsed = JSON.parse(stdout.toString("utf8")) as {
			totalPages?: number;
			pages?: RenderedPdfPageImage[];
		};
		return { v: 1, ok: true, totalPages: parsed.totalPages, pages: parsed.pages };
	} catch (error) {
		const message = errorDetail(error);
		if (
			isMissingBinary(error) ||
			message.includes("No module named 'pypdfium2'") ||
			message.includes("No module named 'PIL'")
		) {
			return null;
		}
		return { v: 1, ok: false, error: `python3 pypdfium2 failed: ${message}` };
	}
}

/** Render PDF pages via local CLI tools (pdftoppm -> mutool -> python3 pypdfium2) without shell interpolation. */
export async function renderPdfPagesWithCli(
	spec: CliSpec,
	run: CliCommandRunner = defaultRunner,
): Promise<CliRenderResult> {
	const tried =
		(await tryPdftoppm(spec, run)) ?? (await tryMutool(spec, run)) ?? (await tryPythonPypdfium2(spec, run));
	if (tried) return tried;
	return {
		v: 1,
		ok: false,
		error:
			"No local PDF renderer found (tried pdftoppm, mutool, python3+pypdfium2). Install poppler (`brew install poppler`), MuPDF (`mutool`), or `pip install pypdfium2 pillow`, or run in a host that provides PDF page rendering.",
	};
}

function validateCliFallbackPages(raw: unknown): number[] | undefined {
	if (
		!Array.isArray(raw) ||
		raw.length < PDF_RENDER_LIMITS.minPages ||
		raw.length > PDF_RENDER_LIMITS.maxPages
	) {
		return undefined;
	}
	const out: number[] = [];
	for (const entry of raw) {
		if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1) return undefined;
		out.push(entry);
	}
	return out;
}

const SENSITIVE_SYSTEM_ROOTS = [
	"/etc",
	"/private/etc",
	"/var/run",
	"/private/var/run",
	"/proc",
	"/sys",
	"/dev",
	"/system",
	"/library/keychains",
];
const SENSITIVE_HOME_REL_PATHS = [
	".ssh",
	".aws",
	".gnupg",
	".config",
	".kube",
	".docker",
	".netrc",
	".npmrc",
	join("Library", "Keychains"),
	join(".pi", "agent", "auth.json"),
];
const WINDOWS_SENSITIVE_ROOT_RE = /^[a-z]:\/(?:windows|programdata)(?:\/|$)/iu;

function normalizePosixLower(pathValue: string): string {
	return pathValue.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
}

function isWithinSensitivePrefix(root: string, target: string): boolean {
	const normRoot = normalizePosixLower(root);
	const normTarget = normalizePosixLower(target);
	return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

function isFilesystemRoot(resolvedPath: string): boolean {
	const parsed = parse(resolvedPath);
	return parsed.root !== "" && resolvedPath === parsed.root;
}

export async function isSensitivePdfPath(realPath: string, customHome?: string): Promise<boolean> {
	const slashPath = realPath.replaceAll("\\", "/");
	if (WINDOWS_SENSITIVE_ROOT_RE.test(slashPath)) return true;
	if (SENSITIVE_SYSTEM_ROOTS.some((root) => isWithinSensitivePrefix(root, realPath))) return true;
	const canonicalHome = customHome ?? (await realpath(homedir()).catch(() => resolve(homedir())));
	return SENSITIVE_HOME_REL_PATHS.some((rel) =>
		isWithinSensitivePrefix(resolve(canonicalHome, rel), realPath),
	);
}

async function hasPdfHeader(resolvedFile: string): Promise<boolean> {
	const handle = await open(resolvedFile, "r");
	try {
		const buf = Buffer.alloc(5);
		const { bytesRead } = await handle.read(buf, 0, 5, 0);
		return bytesRead === 5 && buf.toString("ascii") === "%PDF-";
	} finally {
		await handle.close();
	}
}

export async function validateCliPdfPath(rawPath: string, allowedRoots?: readonly string[]): Promise<string> {
	if (rawPath.includes("\0") || !isAbsolute(rawPath) || extname(rawPath).toLowerCase() !== ".pdf") {
		throw new Error("PDF CLI fallback requires an absolute .pdf path without NUL bytes");
	}
	if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
		throw new Error("PDF CLI fallback requires non-empty allowedRoots");
	}
	const resolvedFile = await realpath(rawPath);
	if (extname(resolvedFile).toLowerCase() !== ".pdf") {
		throw new Error("Resolved PDF path must have a .pdf extension");
	}
	if (await isSensitivePdfPath(resolvedFile)) {
		throw new Error("PDF CLI fallback refuses sensitive system or credential paths");
	}
	const resolvedRoots = await Promise.all(
		[...new Set(allowedRoots)].map((root) => realpath(root).catch(() => resolve(root))),
	);
	const validRoots: string[] = [];
	for (const root of resolvedRoots) {
		if (!isFilesystemRoot(root) && !(await isSensitivePdfPath(root))) validRoots.push(root);
	}
	if (validRoots.length === 0 || !validRoots.some((root) => contained(root, resolvedFile))) {
		throw new Error("PDF CLI fallback path escapes allowed roots");
	}
	const info = await stat(resolvedFile);
	if (!info.isFile()) throw new Error("PDF CLI fallback path must point to a regular file");
	if (info.size <= 0) throw new Error("PDF file is empty");
	if (info.size > PDF_RENDER_LIMITS.maxInputPdfBytes) {
		throw new Error(`PDF file exceeds hard limit of ${PDF_RENDER_LIMITS.maxInputPdfBytes} bytes (100 MiB)`);
	}
	if (!(await hasPdfHeader(resolvedFile))) {
		throw new Error("PDF file header does not start with %PDF-");
	}
	return resolvedFile;
}

/** Attach the local CLI fallback via a write-once private bridge (never on the public event bus). */
export function registerPdfPageCliFallback(
	pi: { events?: object },
	run: CliCommandRunner = defaultRunner,
): void {
	if (!pi.events || typeof pi.events !== "object") return;
	getPdfCliFallbackBridge().register(pi.events, async (req: PdfCliFallbackSpec) => {
		if (!req || typeof req !== "object" || req.v !== 1 || typeof req.path !== "string") {
			return { v: 1, ok: false, error: "Invalid PDF CLI fallback request" };
		}
		const pages = validateCliFallbackPages(req.pages);
		if (!pages) {
			return { v: 1, ok: false, error: "Invalid page list for PDF CLI fallback" };
		}
		if (!Array.isArray(req.allowedRoots) || req.allowedRoots.length === 0) {
			return { v: 1, ok: false, error: "PDF CLI fallback requires non-empty allowedRoots" };
		}
		const safePath = await validateCliPdfPath(req.path, req.allowedRoots);
		return renderPdfPagesWithCli(
			{
				v: 1,
				path: safePath,
				pages,
				dpi: Math.round(
					clamp(req.dpi, PDF_RENDER_LIMITS.minDpi, PDF_RENDER_LIMITS.maxDpi, PDF_RENDER_LIMITS.defaultDpi),
				),
				maxEdgePx: Math.round(
					clamp(
						req.maxEdgePx,
						PDF_RENDER_LIMITS.minMaxEdgePx,
						PDF_RENDER_LIMITS.maxMaxEdgePx,
						PDF_RENDER_LIMITS.defaultMaxEdgePx,
					),
				),
				format: req.format === "png" ? "png" : "jpeg",
				quality: clamp(
					req.quality,
					PDF_RENDER_LIMITS.minQuality,
					PDF_RENDER_LIMITS.maxQuality,
					PDF_RENDER_LIMITS.defaultQuality,
				),
			},
			run,
		);
	});
}
