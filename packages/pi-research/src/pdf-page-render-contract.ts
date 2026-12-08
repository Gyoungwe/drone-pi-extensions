/** Versioned host event topic for rendering PDF pages to raster images. */
export const PDF_RENDER_TOPIC = "pi-research:render-pdf-pages";

/** Brand of a genuine host render reply (prevents spoofing on the shared event bus). */
export const PDF_RENDER_BRAND = Symbol.for("@gyoungwe/pi-research/render-pdf-pages@1");

/** Registry key for the internal WeakMap connecting the full entry's CLI fallback to the read-only tool. */
export const PDF_RENDER_CLI_BRAND = Symbol.for("@gyoungwe/pi-research/render-pdf-pages-cli@1");

export const PDF_RENDER_LIMITS = Object.freeze({
	minPages: 1,
	maxPages: 4,
	minDpi: 72,
	maxDpi: 220,
	defaultDpi: 150,
	minMaxEdgePx: 512,
	maxMaxEdgePx: 2048,
	defaultMaxEdgePx: 1568,
	minQuality: 0.5,
	maxQuality: 0.95,
	defaultQuality: 0.85,
	maxInputPdfBytes: 100 * 1024 * 1024,
	maxPageImageBytes: 4 * 1024 * 1024,
	maxTotalImageBytes: 12 * 1024 * 1024,
});

export interface PdfPageRenderRequest {
	readonly v: 1;
	readonly path: string;
	readonly pages: readonly number[];
	readonly dpi: number;
	readonly maxEdgePx: number;
	readonly format: "jpeg" | "png";
	readonly quality: number;
	reply(result: unknown): void;
}

export interface RenderedPdfPageImage {
	readonly page: number;
	readonly mimeType: "image/jpeg" | "image/png";
	readonly data: string;
	readonly width: number;
	readonly height: number;
	readonly bytes: number;
}

export interface PdfPageRenderReply {
	readonly v: 1;
	readonly [PDF_RENDER_BRAND]: true;
	readonly ok: boolean;
	readonly totalPages?: number;
	readonly pages?: readonly RenderedPdfPageImage[];
	readonly error?: string;
}

export type PdfCliFallbackSpec = Omit<PdfPageRenderRequest, "reply"> & {
	readonly allowedRoots?: readonly string[];
};

export type PdfCliFallbackHandler = (
	spec: PdfCliFallbackSpec,
) => Promise<Omit<PdfPageRenderReply, typeof PDF_RENDER_BRAND>>;

export interface PdfCliFallbackBridge {
	readonly register: (events: object, handler: PdfCliFallbackHandler) => boolean;
	readonly invoke: (
		events: object,
		spec: PdfCliFallbackSpec,
	) => Promise<Omit<PdfPageRenderReply, typeof PDF_RENDER_BRAND>> | undefined;
}

export function getPdfCliFallbackBridge(): PdfCliFallbackBridge {
	const holder = globalThis as Record<symbol, unknown>;
	const existing = holder[PDF_RENDER_CLI_BRAND];
	if (
		typeof existing === "object" &&
		existing !== null &&
		typeof (existing as PdfCliFallbackBridge).register === "function" &&
		typeof (existing as PdfCliFallbackBridge).invoke === "function"
	) {
		return existing as PdfCliFallbackBridge;
	}
	const handlers = new WeakMap<object, PdfCliFallbackHandler>();
	const created: PdfCliFallbackBridge = Object.freeze({
		register(events: object, handler: PdfCliFallbackHandler): boolean {
			if (handlers.has(events)) return false;
			handlers.set(events, handler);
			return true;
		},
		invoke(events: object, spec: PdfCliFallbackSpec) {
			const handler = handlers.get(events);
			return handler ? handler(spec) : undefined;
		},
	});
	Object.defineProperty(holder, PDF_RENDER_CLI_BRAND, {
		value: created,
		configurable: false,
		enumerable: false,
		writable: false,
	});
	return created;
}

export function isBrandedPdfRenderReply(value: unknown): value is PdfPageRenderReply {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as Record<symbol, unknown>)[PDF_RENDER_BRAND] === true
	);
}

export function validateRenderedPdfImages(
	pages: readonly RenderedPdfPageImage[] | undefined,
): readonly RenderedPdfPageImage[] {
	if (!Array.isArray(pages) || pages.length === 0) {
		throw new Error("PDF renderer returned no page images");
	}
	if (pages.length > PDF_RENDER_LIMITS.maxPages) {
		throw new Error(`PDF renderer returned more than ${PDF_RENDER_LIMITS.maxPages} pages`);
	}
	let totalBytes = 0;
	const validated: RenderedPdfPageImage[] = [];
	for (const item of pages) {
		if (
			!item ||
			typeof item !== "object" ||
			typeof item.page !== "number" ||
			!Number.isInteger(item.page) ||
			item.page < 1 ||
			(item.mimeType !== "image/jpeg" && item.mimeType !== "image/png") ||
			typeof item.data !== "string" ||
			item.data.length === 0 ||
			item.data.startsWith("data:")
		) {
			throw new Error("PDF renderer returned an invalid page image payload");
		}
		const decodedBytes = Buffer.byteLength(item.data, "base64");
		const reportedBytes =
			typeof item.bytes === "number" && Number.isFinite(item.bytes) && item.bytes > 0
				? Math.max(item.bytes, decodedBytes)
				: decodedBytes;
		if (reportedBytes > PDF_RENDER_LIMITS.maxPageImageBytes) {
			throw new Error(`Rendered page ${item.page} exceeds 4 MiB limit (${reportedBytes} bytes)`);
		}
		totalBytes += reportedBytes;
		if (totalBytes > PDF_RENDER_LIMITS.maxTotalImageBytes) {
			throw new Error(`Total rendered image size exceeds 12 MiB limit (${totalBytes} bytes)`);
		}
		validated.push({
			page: item.page,
			mimeType: item.mimeType,
			data: item.data,
			width: typeof item.width === "number" && Number.isFinite(item.width) ? item.width : 0,
			height: typeof item.height === "number" && Number.isFinite(item.height) ? item.height : 0,
			bytes: decodedBytes,
		});
	}
	return validated;
}
