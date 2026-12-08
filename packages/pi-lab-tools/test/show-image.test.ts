import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_CONTEXT_IMAGE_BYTES, makeShowImageTool, VISUAL_UNAVAILABLE_NOTICE } from "../src/show-image.js";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
	"base64",
);

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-lab-show-image-"));
	tempDirs.push(dir);
	return dir;
}

function makeCtx(cwd: string, model?: { input?: ("text" | "image")[] }): ExtensionContext {
	return { cwd, model } as unknown as ExtensionContext;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("show_image multimodal context support (P0-3)", () => {
	it("attaches ImageContent to content and preserves details.images for multimodal models", async () => {
		const dir = createTempDir();
		writeFileSync(join(dir, "fig1.png"), TINY_PNG);

		const tool = makeShowImageTool();
		const res = await tool.execute(
			"call-1",
			{ paths: ["fig1.png"] },
			undefined,
			undefined,
			makeCtx(dir, { input: ["text", "image"] }),
		);

		expect(res.details?.images).toHaveLength(1);
		expect(res.details?.images[0]?.mimeType).toBe("image/png");
		expect(res.details?.images[0]?.data).toBe(TINY_PNG.toString("base64"));

		expect(res.content).toHaveLength(2);
		expect(res.content[0]).toEqual({
			type: "text",
			text: "Image displayed to the user in the chat: fig1.png",
		});
		expect(res.content[1]).toEqual({
			type: "image",
			mimeType: "image/png",
			data: TINY_PNG.toString("base64"),
		});
	});

	it("returns explicit visual_unavailable notice without ImageContent for text-only models", async () => {
		const dir = createTempDir();
		writeFileSync(join(dir, "fig1.png"), TINY_PNG);

		const tool = makeShowImageTool();
		const res = await tool.execute(
			"call-2",
			{ paths: ["fig1.png"] },
			undefined,
			undefined,
			makeCtx(dir, { input: ["text"] }),
		);

		expect(res.details?.images).toHaveLength(1);
		expect(res.content).toHaveLength(1);
		const first = res.content[0];
		expect(first?.type).toBe("text");
		if (first?.type === "text") {
			expect(first.text).toContain(VISUAL_UNAVAILABLE_NOTICE);
		}
	});

	it("supports include_in_context: false for frontend display only", async () => {
		const dir = createTempDir();
		writeFileSync(join(dir, "fig1.png"), TINY_PNG);

		const tool = makeShowImageTool();
		const res = await tool.execute(
			"call-3",
			{ paths: ["fig1.png"], include_in_context: false },
			undefined,
			undefined,
			makeCtx(dir, { input: ["text", "image"] }),
		);

		expect(res.details?.images).toHaveLength(1);
		expect(res.content).toHaveLength(1);
		expect(res.content[0]).toEqual({
			type: "text",
			text: "Image displayed to the user in the chat: fig1.png",
		});
	});
});

describe("show_image context guards (P0-3)", () => {
	it("skips oversized (>4MB) images from LLM context while keeping chat UI details", async () => {
		const dir = createTempDir();
		const bigBuf = Buffer.alloc(MAX_CONTEXT_IMAGE_BYTES + 1024, 0x41);
		writeFileSync(join(dir, "huge.png"), bigBuf);

		const tool = makeShowImageTool();
		const res = await tool.execute(
			"call-4",
			{ paths: ["huge.png"] },
			undefined,
			undefined,
			makeCtx(dir, { input: ["text", "image"] }),
		);

		expect(res.details?.images).toHaveLength(1);
		expect(res.content).toHaveLength(1);
		const first = res.content[0];
		expect(first?.type).toBe("text");
		if (first?.type === "text") {
			expect(first.text).toContain("context_image_skipped");
			expect(first.text).toContain("huge.png");
		}
	});

	it("returns visual_unavailable when include_in_context is explicitly true but model is absent", async () => {
		const dir = createTempDir();
		writeFileSync(join(dir, "fig1.png"), TINY_PNG);

		const tool = makeShowImageTool();
		const res = await tool.execute(
			"call-5",
			{ paths: ["fig1.png"], include_in_context: true },
			undefined,
			undefined,
			makeCtx(dir, undefined),
		);

		expect(res.content).toHaveLength(1);
		const first = res.content[0];
		expect(first?.type).toBe("text");
		if (first?.type === "text") {
			expect(first.text).toContain(VISUAL_UNAVAILABLE_NOTICE);
		}
	});
});
