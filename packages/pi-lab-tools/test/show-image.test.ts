import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	isSensitiveImagePath,
	MAX_CONTEXT_IMAGE_BYTES,
	MAX_TOTAL_CONTEXT_IMAGE_BYTES,
	MAX_TOTAL_DETAILS_BYTES,
	makeShowImageTool,
	VISUAL_UNAVAILABLE_NOTICE,
} from "../src/show-image.js";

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
		expect(res.details?.attachedPaths).toEqual(["fig1.png"]);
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
		expect(res.details?.attachedPaths).toEqual([]);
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
		expect(res.details?.attachedPaths).toEqual([]);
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
		TINY_PNG.copy(bigBuf);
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

describe("show_image security and aggregate context cap (P0-3)", () => {
	it("blocks symlink-to-non-image exfiltration, relative ../ traversal, and NUL bytes", async () => {
		const dir = createTempDir();
		const outside = createTempDir();
		writeFileSync(join(outside, "secret.txt"), "top-secret");
		writeFileSync(join(outside, "outside.png"), TINY_PNG);
		symlinkSync(join(outside, "secret.txt"), join(dir, "spoofed.png"));

		const tool = makeShowImageTool();
		await expect(
			tool.execute("call-spoof", { paths: ["spoofed.png"] }, undefined, undefined, makeCtx(dir)),
		).rejects.toThrow(/resolved path is not a supported image type/i);

		const nested = createTempDir();
		const relEscape = join("..", outside.split("/").at(-1) ?? "", "outside.png");
		await expect(
			tool.execute("call-escape", { paths: [relEscape] }, undefined, undefined, makeCtx(nested)),
		).rejects.toThrow(/escapes working directory/i);

		await expect(
			tool.execute("call-nul", { paths: ["fig.png\0.txt"] }, undefined, undefined, makeCtx(dir)),
		).rejects.toThrow(/NUL/i);
	});

	it("enforces 12MB aggregate context cap across multiple images while keeping chat UI details", async () => {
		const dir = createTempDir();
		const tool = makeShowImageTool();
		const chunk = Buffer.alloc(Math.floor(3.5 * 1024 * 1024), 0x42);
		TINY_PNG.copy(chunk);
		for (const name of ["a.png", "b.png", "c.png", "d.png"]) {
			writeFileSync(join(dir, name), chunk);
		}
		const res = await tool.execute(
			"call-total-cap",
			{ paths: ["a.png", "b.png", "c.png", "d.png"] },
			undefined,
			undefined,
			makeCtx(dir, { input: ["text", "image"] }),
		);
		expect(MAX_TOTAL_CONTEXT_IMAGE_BYTES).toBe(12 * 1024 * 1024);
		expect(res.details?.images).toHaveLength(4);
		expect(res.details?.attachedPaths).toEqual(["a.png", "b.png", "c.png"]);
		expect(res.content).toHaveLength(4);
		const textBlock = res.content[0];
		expect(textBlock?.type).toBe("text");
		if (textBlock?.type === "text") {
			expect(textBlock.text).toContain("context_image_skipped");
			expect(textBlock.text).toContain("d.png");
		}
	});
});

describe("show_image T891 magic bytes, sensitive paths, and 16MB details cap", () => {
	it("rejects spoofed image extensions via magic-byte validation", async () => {
		const dir = createTempDir();
		writeFileSync(join(dir, "fake.png"), "not actually a png");
		writeFileSync(join(dir, "short.png"), Buffer.from([0x89, 0x50, 0x4e]));
		writeFileSync(join(dir, "bad.gif"), Buffer.from("GIF8xx"));
		writeFileSync(join(dir, "fake.jpg"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]));
		writeFileSync(join(dir, "fake.webp"), Buffer.from("RIFF1234AVI "));
		const tool = makeShowImageTool();

		for (const name of ["fake.png", "short.png", "bad.gif", "fake.jpg", "fake.webp"]) {
			await expect(
				tool.execute("call-magic", { paths: [name] }, undefined, undefined, makeCtx(dir)),
			).rejects.toThrow(/does not match/i);
		}

		// Valid JPEG, GIF, WebP, BMP, and uppercase .PNG headers pass
		writeFileSync(join(dir, "OK.PNG"), TINY_PNG);
		writeFileSync(join(dir, "ok.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
		writeFileSync(join(dir, "ok.gif"), Buffer.from("GIF89a\x01\x00"));
		writeFileSync(join(dir, "ok.webp"), Buffer.from("RIFF\x00\x00\x00\x00WEBP"));
		writeFileSync(join(dir, "ok.bmp"), Buffer.from([0x42, 0x4d, 0x00, 0x00]));
		const okRes = await tool.execute(
			"call-valid-magic",
			{ paths: ["OK.PNG", "ok.jpg", "ok.gif", "ok.webp", "ok.bmp"] },
			undefined,
			undefined,
			makeCtx(dir),
		);
		expect(okRes.details?.images).toHaveLength(5);
	});

	it("enforces aggregate 16MB details.images payload cap", async () => {
		const dir = createTempDir();
		const chunk = Buffer.alloc(Math.floor(3.5 * 1024 * 1024), 0x42);
		TINY_PNG.copy(chunk);
		const names = ["p1.png", "p2.png", "p3.png", "p4.png", "p5.png"];
		for (const name of names) writeFileSync(join(dir, name), chunk);

		const tool = makeShowImageTool();
		expect(MAX_TOTAL_DETAILS_BYTES).toBe(16 * 1024 * 1024);
		await expect(
			tool.execute("call-details-cap", { paths: names }, undefined, undefined, makeCtx(dir)),
		).rejects.toThrow(/total image payload exceeds/i);
	});

	it("blocks sensitive system and credential paths including uppercase and Windows paths", () => {
		const fakeHome = "/Users/researcher";
		expect(isSensitiveImagePath("/etc/passwd.png", fakeHome)).toBe(true);
		expect(isSensitiveImagePath("/ETC/passwd.png", fakeHome)).toBe(true);
		expect(isSensitiveImagePath("/private/etc/secret.png", fakeHome)).toBe(true);
		expect(isSensitiveImagePath(`${fakeHome}/.ssh/key.png`, fakeHome)).toBe(true);
		expect(isSensitiveImagePath(`${fakeHome}/.SSH/key.png`, fakeHome)).toBe(true);
		expect(isSensitiveImagePath(`${fakeHome}/.aws/creds.png`, fakeHome)).toBe(true);
		expect(isSensitiveImagePath(`${fakeHome}/.gnupg/pub.png`, fakeHome)).toBe(true);
		expect(isSensitiveImagePath(`${fakeHome}/.config/app/token.png`, fakeHome)).toBe(true);
		expect(isSensitiveImagePath(`${fakeHome}/.pi/agent/auth.json`, fakeHome)).toBe(true);
		expect(isSensitiveImagePath("C:\\Windows\\System32\\secret.png", fakeHome)).toBe(true);
		expect(isSensitiveImagePath(`${fakeHome}/Desktop/figure1.png`, fakeHome)).toBe(false);
	});
});

describe("show_image attachedPaths alignment and visual quota (T-R3)", () => {
	it("keeps details.attachedPaths 1:1 aligned with image content blocks when oversized middle image is skipped", async () => {
		const dir = createTempDir();
		const bigBuf = Buffer.alloc(MAX_CONTEXT_IMAGE_BYTES + 1024, 0x41);
		TINY_PNG.copy(bigBuf);
		writeFileSync(join(dir, "fig1.png"), TINY_PNG);
		writeFileSync(join(dir, "huge.png"), bigBuf);
		writeFileSync(join(dir, "fig3.png"), TINY_PNG);

		const tool = makeShowImageTool();
		expect(tool.description).toContain("9 original images");
		expect(tool.description).toContain("16 MiB");
		expect(tool.description).toContain("3");

		const res = await tool.execute(
			"call-align",
			{ paths: ["fig1.png", "huge.png", "fig3.png"] },
			undefined,
			undefined,
			makeCtx(dir, { input: ["text", "image"] }),
		);

		const imageBlocks = res.content.filter((block) => block.type === "image");
		expect(res.details?.paths).toEqual(["fig1.png", "huge.png", "fig3.png"]);
		expect(res.details?.images).toHaveLength(3);
		expect(imageBlocks).toHaveLength(2);
		expect(res.details?.attachedPaths).toEqual(["fig1.png", "fig3.png"]);
		expect(res.details?.attachedPaths).toHaveLength(imageBlocks.length);
	});

	it("blocks relative symlink escaping workspace to a valid PNG and never leaks symlink targets in attachedPaths", async () => {
		const dir = createTempDir();
		const outside = createTempDir();
		writeFileSync(join(outside, "outside.png"), TINY_PNG);
		symlinkSync(join(outside, "outside.png"), join(dir, "escape-link.png"));
		writeFileSync(join(dir, "real.png"), TINY_PNG);
		symlinkSync(join(dir, "real.png"), join(dir, "local-link.png"));

		const tool = makeShowImageTool();
		await expect(
			tool.execute("call-sym-esc", { paths: ["escape-link.png"] }, undefined, undefined, makeCtx(dir)),
		).rejects.toThrow(/escapes working directory/i);

		const ok = await tool.execute(
			"call-sym-ok",
			{ paths: ["local-link.png"] },
			undefined,
			undefined,
			makeCtx(dir, { input: ["text", "image"] }),
		);
		expect(ok.details?.attachedPaths).toEqual(["local-link.png"]);
		expect(ok.content.filter((b) => b.type === "image")).toHaveLength(1);
	});
});
