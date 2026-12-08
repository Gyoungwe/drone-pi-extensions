import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { FIGURES_PRESENTATION_NAMESPACE, type ShowImageDetails } from "./contracts.js";

/** Per-image size limit: base64 in details is persisted in session logs and sent to the UI. */
const MAX_BYTES = 10 * 1024 * 1024;
/** Safe per-image limit for attaching ImageContent directly into the LLM context. */
export const MAX_CONTEXT_IMAGE_BYTES = 4 * 1024 * 1024;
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

async function loadImageFiles(paths: readonly string[], cwd: string): Promise<LoadedImage[]> {
	const loaded: LoadedImage[] = [];
	for (const rawPath of paths) {
		const fullPath = resolveShowImagePath(rawPath, cwd);
		const mimeType = MIME_BY_EXT[extname(fullPath).toLowerCase()];
		if (!mimeType) {
			throw new Error(
				`show_image: unsupported image type for "${rawPath}" (supported: png, jpg, jpeg, gif, webp, bmp)`,
			);
		}
		const info = await stat(fullPath).catch(() => {
			throw new Error(`show_image: file not found: ${fullPath}`);
		});
		if (!info.isFile()) throw new Error(`show_image: not a file: ${fullPath}`);
		if (info.size > MAX_BYTES) {
			throw new Error(
				`show_image: image too large (${Math.ceil(info.size / 1024 / 1024)}MB > ${MAX_BYTES / 1024 / 1024}MB limit): ${rawPath}`,
			);
		}
		loaded.push({
			rawPath,
			data: (await readFile(fullPath)).toString("base64"),
			mimeType,
			size: info.size,
		});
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
			const oversized: string[] = [];
			for (const item of loaded) {
				if (item.size > MAX_CONTEXT_IMAGE_BYTES) {
					oversized.push(`${item.rawPath} (${(item.size / (1024 * 1024)).toFixed(1)}MB)`);
				} else {
					contentImages.push({ type: "image", data: item.data, mimeType: item.mimeType });
				}
			}
			if (oversized.length > 0) {
				summaryLines.push(
					`[context_image_skipped: exceeds ${MAX_CONTEXT_IMAGE_BYTES / (1024 * 1024)}MB context limit (displayed in chat UI only): ${oversized.join(", ")}]`,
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
