import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { FIGURES_PRESENTATION_NAMESPACE, type ShowImageDetails } from "./contracts.js";

/** Per-image size limit: base64 in details is persisted in session logs and sent to the UI. */
const MAX_BYTES = 10 * 1024 * 1024;
/** Maximum images per call. */
const MAX_IMAGES = 9;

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

export function makeShowImageTool(): ToolDefinition<typeof showImageParams, ShowImageDetails> {
	return {
		name: "show_image",
		label: "Show Image",
		namespace: FIGURES_PRESENTATION_NAMESPACE,
		exposure: "direct",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description:
			"Display image files to the user in the chat UI. Use ONLY when the user explicitly asks to see images, or when showing visual content is clearly necessary (e.g. screenshots or plots you just produced). Pass multiple related images in one paths array. Images are shown to the user via details and are not added to your context.",
		promptSnippet: "show_image({paths})",
		parameters: showImageParams,
		execute: async (
			_toolCallId,
			params,
			_signal,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<ShowImageDetails>> => {
			const images: ShowImageDetails["images"] = [];
			for (const rawPath of params.paths) {
				const fullPath = resolveShowImagePath(rawPath, ctx.cwd);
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
				images.push({ data: (await readFile(fullPath)).toString("base64"), mimeType });
			}
			const count = images.length;
			return {
				content: [
					{
						type: "text",
						text:
							count === 1
								? `Image displayed to the user in the chat: ${params.paths[0]}`
								: `${count} images displayed to the user in the chat: ${params.paths.join(", ")}`,
					},
				],
				details: { v: 1, paths: [...params.paths], images },
			};
		},
	};
}
