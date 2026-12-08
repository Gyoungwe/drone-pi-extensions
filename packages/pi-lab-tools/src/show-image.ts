import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { FIGURES_PRESENTATION_NAMESPACE, type ShowImageDetails } from "./contracts.js";

/** Per-image size limit: base64 in details is persisted in session logs and sent to the UI. */
const MAX_BYTES = 10 * 1024 * 1024;
/** Aggregate size limit across all images returned in details.images (prevents JSONL bloat/OOM). */
export const MAX_TOTAL_DETAILS_BYTES = 16 * 1024 * 1024;
/** Safe per-image limit for attaching ImageContent directly into the LLM context. */
export const MAX_CONTEXT_IMAGE_BYTES = 4 * 1024 * 1024;
/** Safe aggregate limit for attaching multiple ImageContent blocks in one tool call. */
export const MAX_TOTAL_CONTEXT_IMAGE_BYTES = 12 * 1024 * 1024;
/** Maximum images per call. */
const MAX_IMAGES = 9;
export const VISUAL_UNAVAILABLE_NOTICE =
	"[visual_unavailable: current model does not support image input; do not fabricate visual critique]";

const MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
};

const showImageParams = Type.Object({
	paths: Type.Array(
		Type.String({
			description:
				"Path to an image file: absolute, relative to the working directory, or starting with ~ (home directory)",
		}),
		{
			minItems: 1,
			maxItems: MAX_IMAGES,
			description: `Image file paths to display (1-${MAX_IMAGES})`,
		},
	),
	include_in_context: Type.Optional(
		Type.Boolean({
			description:
				"Attach images into model context as ImageContent when the active model supports image input (defaults to true for multimodal models; set false for chat UI display only).",
		}),
	),
});

/** Normalize Unicode spaces (e.g. macOS screenshot narrow spaces) to ASCII space. */
const UNICODE_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]/gu;

export function resolveShowImagePath(rawPath: string, cwd: string, home: string = homedir()): string {
	let normalized = rawPath.replaceAll(UNICODE_SPACES, " ");
	if (normalized === "~") normalized = home;
	else if (normalized.startsWith("~/") || normalized.startsWith("~\\"))
		normalized = join(home, normalized.slice(2));
	return isAbsolute(normalized) ? normalized : resolve(cwd, normalized);
}

interface LoadedImage {
	readonly rawPath: string;
	readonly data: string;
	readonly mimeType: string;
	readonly size: number;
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

function isInsideDir(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function isWithinSensitivePrefix(root: string, target: string): boolean {
	const normRoot = root.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
	const normTarget = target.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
	return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

export function isSensitiveImagePath(realPath: string, canonicalHome: string = homedir()): boolean {
	if (WINDOWS_SENSITIVE_ROOT_RE.test(realPath.replaceAll("\\", "/"))) return true;
	if (SENSITIVE_SYSTEM_ROOTS.some((root) => isWithinSensitivePrefix(root, realPath))) return true;
	return SENSITIVE_HOME_REL_PATHS.some((rel) =>
		isWithinSensitivePrefix(resolve(canonicalHome, rel), realPath),
	);
}

function matchesImageMagic(buf: Buffer, mimeType: string): boolean {
	switch (mimeType) {
		case "image/png":
			return buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
		case "image/jpeg":
			return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
		case "image/gif": {
			if (buf.length < 6) return false;
			const header = buf.subarray(0, 6).toString("ascii");
			return header === "GIF87a" || header === "GIF89a";
		}
		case "image/webp":
			return (
				buf.length >= 12 &&
				buf.subarray(0, 4).toString("ascii") === "RIFF" &&
				buf.subarray(8, 12).toString("ascii") === "WEBP"
			);
		case "image/bmp":
			return buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d;
		default:
			return false;
	}
}

async function resolveVerifiedImageFile(
	rawPath: string,
	cwd: string,
	canonicalCwd: string,
	canonicalHome: string,
): Promise<{ realPath: string; resolvedMimeType: string; size: number }> {
	if (rawPath.includes("\0")) {
		throw new Error("show_image: path must not contain NUL bytes");
	}
	const normalized = rawPath.replaceAll(UNICODE_SPACES, " ");
	const isHomePath = normalized === "~" || normalized.startsWith("~/") || normalized.startsWith("~\\");
	const isRelativeInput = !isAbsolute(normalized) && !isHomePath;
	const fullPath = resolveShowImagePath(rawPath, cwd);
	if (!MIME_BY_EXT[extname(fullPath).toLowerCase()]) {
		throw new Error(
			`show_image: unsupported image type for "${rawPath}" (supported: png, jpg, jpeg, gif, webp, bmp)`,
		);
	}
	const realPath = await realpath(fullPath).catch(() => {
		throw new Error(`show_image: file not found: ${fullPath}`);
	});
	const resolvedMimeType = MIME_BY_EXT[extname(realPath).toLowerCase()];
	if (!resolvedMimeType) {
		throw new Error(`show_image: resolved path is not a supported image type: "${rawPath}"`);
	}
	if (isSensitiveImagePath(realPath, canonicalHome)) {
		throw new Error(`show_image: refusing to read sensitive system or credential path: "${rawPath}"`);
	}
	if (isRelativeInput && !isInsideDir(canonicalCwd, realPath)) {
		throw new Error(`show_image: relative path escapes working directory: "${rawPath}"`);
	}
	const info = await stat(realPath).catch(() => {
		throw new Error(`show_image: file not found: ${fullPath}`);
	});
	if (!info.isFile()) throw new Error(`show_image: not a file: ${fullPath}`);
	if (info.size > MAX_BYTES) {
		throw new Error(
			`show_image: image too large (${Math.ceil(info.size / 1024 / 1024)}MB > ${MAX_BYTES / 1024 / 1024}MB limit): ${rawPath}`,
		);
	}
	return { realPath, resolvedMimeType, size: info.size };
}

async function loadImageFiles(paths: readonly string[], cwd: string): Promise<LoadedImage[]> {
	const loaded: LoadedImage[] = [];
	const canonicalCwd = await realpath(resolve(cwd)).catch(() => resolve(cwd));
	const canonicalHome = await realpath(homedir()).catch(() => resolve(homedir()));
	let totalBytes = 0;
	for (const rawPath of paths) {
		const { realPath, resolvedMimeType, size } = await resolveVerifiedImageFile(
			rawPath,
			cwd,
			canonicalCwd,
			canonicalHome,
		);
		if (totalBytes + size > MAX_TOTAL_DETAILS_BYTES) {
			throw new Error(
				`show_image: total image payload exceeds ${MAX_TOTAL_DETAILS_BYTES / (1024 * 1024)}MB limit`,
			);
		}
		const buf = await readFile(realPath);
		if (buf.length > MAX_BYTES) {
			throw new Error(
				`show_image: image too large (${Math.ceil(buf.length / 1024 / 1024)}MB > ${MAX_BYTES / 1024 / 1024}MB limit): ${rawPath}`,
			);
		}
		if (totalBytes + buf.length > MAX_TOTAL_DETAILS_BYTES) {
			throw new Error(
				`show_image: total image payload exceeds ${MAX_TOTAL_DETAILS_BYTES / (1024 * 1024)}MB limit`,
			);
		}
		if (!matchesImageMagic(buf, resolvedMimeType)) {
			throw new Error(
				`show_image: file content does not match declared image type (${resolvedMimeType}): "${rawPath}"`,
			);
		}
		totalBytes += buf.length;
		loaded.push({ rawPath, data: buf.toString("base64"), mimeType: resolvedMimeType, size: buf.length });
	}
	return loaded;
}

function buildShowImageContent(
	loaded: readonly LoadedImage[],
	includeInContext: boolean | undefined,
	model: { readonly input?: readonly string[] } | undefined,
): AgentToolResult<ShowImageDetails>["content"] {
	const count = loaded.length;
	const paths = loaded.map((item) => item.rawPath);
	const summaryLines = [
		count === 1
			? `Image displayed to the user in the chat: ${paths[0]}`
			: `${count} images displayed to the user in the chat: ${paths.join(", ")}`,
	];
	const modelSupportsImage = Array.isArray(model?.input) && model.input.includes("image");
	const contentImages: { type: "image"; data: string; mimeType: string }[] = [];

	if (includeInContext !== false) {
		if (modelSupportsImage) {
			const skipped: string[] = [];
			let attachedBytes = 0;
			for (const item of loaded) {
				if (
					item.size > MAX_CONTEXT_IMAGE_BYTES ||
					attachedBytes + item.size > MAX_TOTAL_CONTEXT_IMAGE_BYTES
				) {
					skipped.push(`${item.rawPath} (${(item.size / (1024 * 1024)).toFixed(1)}MB)`);
				} else {
					attachedBytes += item.size;
					contentImages.push({ type: "image", data: item.data, mimeType: item.mimeType });
				}
			}
			if (skipped.length > 0) {
				summaryLines.push(
					`[context_image_skipped: exceeds ${MAX_CONTEXT_IMAGE_BYTES / (1024 * 1024)}MB per-image or ${MAX_TOTAL_CONTEXT_IMAGE_BYTES / (1024 * 1024)}MB total context limit (displayed in chat UI only): ${skipped.join(", ")}]`,
				);
			}
		} else if (model !== undefined || includeInContext === true) {
			summaryLines.push(VISUAL_UNAVAILABLE_NOTICE);
		}
	}

	return [{ type: "text", text: summaryLines.join("\n") }, ...contentImages];
}

export function makeShowImageTool(): ToolDefinition<typeof showImageParams, ShowImageDetails> {
	return {
		name: "show_image",
		label: "Show Image",
		namespace: FIGURES_PRESENTATION_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description:
			"Display image files to the user in the chat UI and, when the active model supports image input (and include_in_context is not false), attach images (<= 4MB each) into model context for visual inspection. Pass multiple related images in one paths array.",
		promptSnippet: "show_image({paths, include_in_context?})",
		parameters: showImageParams,
		execute: async (
			_toolCallId,
			params,
			_signal,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<ShowImageDetails>> => {
			const loaded = await loadImageFiles(params.paths, ctx.cwd);
			const images: ShowImageDetails["images"] = loaded.map(({ data, mimeType }) => ({ data, mimeType }));
			const content = buildShowImageContent(loaded, params.include_in_context, ctx.model);
			return {
				content,
				details: { v: 1, paths: [...params.paths], images },
			};
		},
	};
}
