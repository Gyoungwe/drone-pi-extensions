import { realpath, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { contained, type SourceRecord } from "./evidence-sources.js";
import type { Loop, Pi } from "./evidence-tools.js";
import { expandTilde, isFilesystemRoot, isSensitiveSourcePath } from "./extra-source-dirs.js";
import {
	getPdfCliFallbackBridge,
	isBrandedPdfRenderReply,
	PDF_RENDER_BRAND,
	PDF_RENDER_LIMITS,
	PDF_RENDER_TOPIC,
	type PdfPageRenderReply,
	type PdfPageRenderRequest,
	type RenderedPdfPageImage,
	validateRenderedPdfImages,
} from "./pdf-page-render-contract.js";
import type { Context } from "./research-loop-tool.js";
import { READ_ONLY, RESEARCH_DETAILS_VERSION } from "./tool-meta.js";

export {
	PDF_RENDER_BRAND,
	PDF_RENDER_LIMITS,
	PDF_RENDER_TOPIC,
	type PdfPageRenderReply,
	type PdfPageRenderRequest,
	type RenderedPdfPageImage,
};

export type PdfRenderFallback = (
	request: Omit<PdfPageRenderRequest, "reply">,
) => Promise<Omit<PdfPageRenderReply, typeof PDF_RENDER_BRAND>>;

export type PdfRenderPi = Pi & {
	events?: { emit(channel: string, data: unknown): void };
};

export interface PdfPageReadToolOptions {
	cliFallback?: PdfRenderFallback;
}

const PDF_READ_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	properties: {
		source_id: {
			type: "string",
			minLength: 1,
			description:
				"Optional source ID returned by research_search_sources (must map to a local .pdf file). Provide either source_id or path.",
		},
		path: {
			type: "string",
			minLength: 1,
			description:
				"Optional workspace-relative or allowed local path to a .pdf file. Provide either source_id or path (used as fallback if source_id is not indexed).",
		},
		pages: {
			type: "array",
			items: { type: "integer", minimum: PDF_RENDER_LIMITS.minPages },
			minItems: PDF_RENDER_LIMITS.minPages,
			maxItems: PDF_RENDER_LIMITS.maxPages,
			description: "1-based page numbers to render visually (hard cap: 1 to 4 pages per call).",
		},
		dpi: {
			type: "integer",
			minimum: PDF_RENDER_LIMITS.minDpi,
			maximum: PDF_RENDER_LIMITS.maxDpi,
			description: "Target render DPI (default 150, clamped to 72..220).",
		},
		max_edge_px: {
			type: "integer",
			minimum: PDF_RENDER_LIMITS.minMaxEdgePx,
			maximum: PDF_RENDER_LIMITS.maxMaxEdgePx,
			description: "Maximum image edge in pixels (default 1568, clamped to 512..2048).",
		},
	},
	required: ["pages"],
};

const NO_RENDERER_MESSAGE =
	"No PDF visual renderer is available (host renderer did not respond, and no local CLI renderer was found). Install poppler (`brew install poppler`), MuPDF (`mutool`), or Python `pypdfium2` + `pillow`, or run in a host that provides PDF page rendering.";

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
	const numeric = typeof value === "number" && Number.isFinite(value) ? value : fallback;
	return Math.round(Math.max(min, Math.min(max, numeric)));
}

function parsePages(raw: unknown): readonly number[] {
	if (!Array.isArray(raw) || raw.length < PDF_RENDER_LIMITS.minPages) {
		throw new Error("pages must be a non-empty array of 1-based positive integers (1 to 4 pages)");
	}
	if (raw.length > PDF_RENDER_LIMITS.maxPages) {
		throw new Error(`pages exceeds hard cap of ${PDF_RENDER_LIMITS.maxPages} pages per call`);
	}
	const seen = new Set<number>();
	for (const entry of raw) {
		if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1) {
			throw new Error("Every entry in pages must be a 1-based positive integer");
		}
		seen.add(entry);
	}
	return Object.freeze([...seen].sort((a, b) => a - b));
}

function lookupSource(loop: Loop, ctx: Context, sourceId: string): SourceRecord | undefined {
	const state = loop.stateFor(ctx);
	return state.index.get(sourceId) ?? state.reads.get(sourceId);
}

async function resolveSafePdfPath(
	loop: Loop,
	ctx: Context,
	sourceIdRaw: unknown,
	pathRaw: unknown,
): Promise<{ realPath: string; sourceId?: string; allowedRoots: readonly string[] }> {
	const sourceId = typeof sourceIdRaw === "string" && sourceIdRaw.trim() ? sourceIdRaw.trim() : undefined;
	const explicitPath = typeof pathRaw === "string" && pathRaw.trim() ? pathRaw.trim() : undefined;
	if (!sourceId && !explicitPath) throw new Error("Provide either source_id or path to a local .pdf file");
	const cwd = resolve(String(ctx?.cwd || process.cwd()));
	const extraDirs = loop.extraSourceDirs();
	let candidate: string;
	let resolvedSourceId: string | undefined;
	let allowedRoots: string[] = [cwd, ...extraDirs];
	const record = sourceId ? lookupSource(loop, ctx, sourceId) : undefined;
	if (record) {
		candidate = record.path;
		resolvedSourceId = sourceId;
		allowedRoots = [cwd, record.root, ...extraDirs];
	} else if (explicitPath) {
		if (explicitPath.includes("\0")) throw new Error("path must not contain NUL bytes");
		candidate = resolve(cwd, expandTilde(explicitPath));
		const state = loop.stateFor(ctx);
		for (const item of [...state.index.values(), ...state.reads.values()]) allowedRoots.push(item.root);
	} else {
		throw new Error("source_id not found in current session; call research_search_sources or pass path");
	}
	if (candidate.includes("\0")) throw new Error("path must not contain NUL bytes");
	if (extname(candidate).toLowerCase() !== ".pdf") {
		throw new Error("research_read_pdf_pages only accepts local .pdf files");
	}
	const resolvedFile = await realpath(candidate);
	if (extname(resolvedFile).toLowerCase() !== ".pdf") {
		throw new Error("Resolved file must have a .pdf extension");
	}
	if (isSensitiveSourcePath(resolvedFile)) {
		throw new Error("PDF path refuses sensitive system or credential paths");
	}
	const resolvedRoots = (
		await Promise.all([...new Set(allowedRoots)].map((root) => realpath(root).catch(() => resolve(root))))
	).filter((root) => !isFilesystemRoot(root) && !isSensitiveSourcePath(root));
	if (!resolvedRoots.some((root) => contained(root, resolvedFile))) {
		throw new Error(
			"PDF path must stay inside the current workspace, indexed source directory, or configured extraSourceDirs",
		);
	}
	const info = await stat(resolvedFile);
	if (!info.isFile()) throw new Error("PDF path must point to a regular file");
	if (info.size <= 0) throw new Error("PDF file is empty");
	if (info.size > PDF_RENDER_LIMITS.maxInputPdfBytes) {
		throw new Error(`PDF file exceeds hard limit of ${PDF_RENDER_LIMITS.maxInputPdfBytes} bytes (100 MiB)`);
	}
	return { realPath: resolvedFile, sourceId: resolvedSourceId, allowedRoots: resolvedRoots };
}

async function requestHostRender(
	pi: PdfRenderPi,
	spec: Omit<PdfPageRenderRequest, "reply">,
): Promise<{ status: "none" } | { status: "refused" } | { status: "accepted"; reply: PdfPageRenderReply }> {
	if (!pi.events) return { status: "none" };
	const replies: unknown[] = [];
	const request: PdfPageRenderRequest = Object.freeze({
		...spec,
		reply: (result: unknown) => {
			replies.push(result);
		},
	});
	pi.events.emit(PDF_RENDER_TOPIC, request);
	if (replies.length === 0) return { status: "none" };
	if (replies.length > 1) return { status: "refused" };
	const resolved = await replies[0];
	if (!isBrandedPdfRenderReply(resolved) || resolved.v !== 1) return { status: "refused" };
	return { status: "accepted", reply: resolved };
}

async function requestCliFallback(
	pi: PdfRenderPi,
	spec: Omit<PdfPageRenderRequest, "reply">,
	allowedRoots: readonly string[],
	cliFallback?: PdfRenderFallback,
): Promise<Omit<PdfPageRenderReply, typeof PDF_RENDER_BRAND> | undefined> {
	if (cliFallback) return cliFallback(spec);
	if (!pi.events || typeof pi.events !== "object") return undefined;
	return getPdfCliFallbackBridge().invoke(pi.events, { ...spec, allowedRoots });
}

function textOnlyResult(text: string, details: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text }],
		details: { v: RESEARCH_DETAILS_VERSION, ...details },
	};
}

function buildRenderedResult(
	images: readonly RenderedPdfPageImage[],
	meta: { renderer: "host" | "cli"; realPath: string; sourceId?: string; totalPages?: number },
) {
	const pageSummary = images
		.map((img) => `page ${img.page} (${img.width}x${img.height}, ${img.mimeType}, ${img.bytes} bytes)`)
		.join("; ");
	const totalLabel = typeof meta.totalPages === "number" ? ` of ${meta.totalPages}` : "";
	const header = `Rendered ${images.length} PDF page(s)${totalLabel} via ${meta.renderer}: ${pageSummary}`;
	return {
		content: [
			{ type: "text" as const, text: header },
			...images.map((img) => ({ type: "image" as const, mimeType: img.mimeType, data: img.data })),
		],
		details: {
			v: RESEARCH_DETAILS_VERSION,
			status: "rendered",
			renderer: meta.renderer,
			path: meta.realPath,
			...(meta.sourceId ? { source_id: meta.sourceId } : {}),
			...(typeof meta.totalPages === "number" ? { total_pages: meta.totalPages } : {}),
			pages: images.map(({ page, mimeType, width, height, bytes }) => ({
				page,
				mimeType,
				width,
				height,
				bytes,
			})),
		},
	};
}

export function registerPdfPageReadTool(
	pi: PdfRenderPi,
	loop: Loop,
	options: PdfPageReadToolOptions = {},
): void {
	pi.registerTool({
		name: "research_read_pdf_pages",
		label: "Research · read PDF pages visually",
		description:
			"Render 1 to 4 specific pages of a local PDF as images for multimodal visual inspection of figures, tables, equations, or scanned pages. Use after research_read_source identifies target page numbers or [visual_recommended: pages ...].（渲染PDF页面查看论文图表公式）",
		...READ_ONLY,
		parameters: PDF_READ_PARAMETERS,
		async execute(_id, params, _signal, _update, ctx) {
			const pages = parsePages(params?.pages);
			const { realPath, sourceId, allowedRoots } = await resolveSafePdfPath(
				loop,
				ctx,
				params?.source_id,
				params?.path,
			);
			if (ctx?.model && !ctx.model.input?.includes("image")) {
				const modelLabel = ctx.model.id ? ` (${ctx.model.id})` : "";
				return textOnlyResult(
					`Current model${modelLabel} does not declare image input capability. Enable "Vision / Image input" in Custom Provider settings or switch to a multimodal model before calling research_read_pdf_pages.`,
					{ status: "model-no-image-input", model: ctx.model.id ?? null, path: realPath, pages },
				);
			}
			const spec: Omit<PdfPageRenderRequest, "reply"> = Object.freeze({
				v: 1,
				path: realPath,
				pages,
				dpi: clampNumber(
					params?.dpi,
					PDF_RENDER_LIMITS.minDpi,
					PDF_RENDER_LIMITS.maxDpi,
					PDF_RENDER_LIMITS.defaultDpi,
				),
				maxEdgePx: clampNumber(
					params?.max_edge_px,
					PDF_RENDER_LIMITS.minMaxEdgePx,
					PDF_RENDER_LIMITS.maxMaxEdgePx,
					PDF_RENDER_LIMITS.defaultMaxEdgePx,
				),
				format: "jpeg",
				quality: PDF_RENDER_LIMITS.defaultQuality,
			});
			const host = await requestHostRender(pi, spec);
			if (host.status === "refused") {
				throw new Error("Refused untrusted or duplicate PDF render reply on pi-research:render-pdf-pages");
			}
			const renderer: "host" | "cli" = host.status === "accepted" ? "host" : "cli";
			const reply =
				host.status === "accepted"
					? host.reply
					: await requestCliFallback(pi, spec, allowedRoots, options.cliFallback);
			if (!reply)
				return textOnlyResult(NO_RENDERER_MESSAGE, { status: "renderer-unavailable", path: realPath, pages });
			if (!reply.ok) {
				return textOnlyResult(reply.error || NO_RENDERER_MESSAGE, {
					status: "render-failed",
					renderer,
					path: realPath,
					pages,
					error: reply.error || "Unknown PDF render error",
				});
			}
			return buildRenderedResult(validateRenderedPdfImages(reply.pages), {
				renderer,
				realPath,
				sourceId,
				totalPages: reply.totalPages,
			});
		},
	});
}
