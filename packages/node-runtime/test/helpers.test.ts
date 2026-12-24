import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { errorMessage } from "../src/error-message.js";
import {
	writeFileAtomic,
	writeFileAtomicSync,
	writeJsonAtomic,
	writeJsonAtomicSync,
} from "../src/fs-atomic.js";
import { hasControlChar as hasControlCharFromIndex } from "../src/index.js";
import {
	asRecord,
	isRecord,
	readBoundedText,
	readJsonIfExists,
	readJsonSafe,
	readText,
} from "../src/json-guard.js";
import {
	assertNoSymlinkEscape,
	assertNoSymlinkSegments,
	assertNotSymlink,
	canonicalizePathSync,
	isPathWithin,
	resolveTrustedDir,
	resolveTrustedPath,
} from "../src/path-safety.js";
import {
	expandHome,
	expandHomePath,
	parseReplyLanguage,
	pickSettingWithLegacy,
	resolvePiAgentDir,
} from "../src/pi-settings.js";
import { hasControlChar } from "../src/text-safety.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "node-runtime-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("error-message", () => {
	it("formats Error and non-Error values", () => {
		expect(errorMessage(new Error("boom"))).toBe("boom");
		expect(errorMessage("plain")).toBe("plain");
		expect(errorMessage(42)).toBe("42");
	});
});

describe("json-guard", () => {
	it("validates records and bounded text", () => {
		expect(isRecord({ a: 1 })).toBe(true);
		expect(isRecord(null)).toBe(false);
		expect(isRecord([])).toBe(false);
		expect(asRecord({ ok: true }, "cfg")).toEqual({ ok: true });
		expect(() => asRecord("no", "cfg")).toThrow("cfg must be an object");
		expect(readText("  hello   world ", "label")).toBe("hello world");
		expect(() => readText("   ", "label")).toThrow("label must be a non-empty bounded string");
		expect(() => readBoundedText(123, "name", { requireString: true })).toThrow(
			"name must be a non-empty string",
		);
		expect(() => readBoundedText("a\u0000b", "name")).toThrow("name must be a non-empty bounded string");
	});

	it("reads JSON safely sync and async", async () => {
		const dir = await makeTempDir();
		const missing = join(dir, "missing.json");
		expect(readJsonSafe(missing)).toBeUndefined();
		await expect(readJsonIfExists(missing)).resolves.toBeUndefined();
		const target = join(dir, "data.json");
		await writeFile(target, '{"x":1}\n', "utf8");
		expect(readJsonSafe(target)).toEqual({ x: 1 });
		await expect(readJsonIfExists(target)).resolves.toEqual({ x: 1 });
	});
});

describe("fs-atomic", () => {
	it("writes text and JSON atomically (async and sync)", async () => {
		const dir = await makeTempDir();
		const asyncFile = join(dir, "nested", "a.txt");
		await writeFileAtomic(asyncFile, "hello", { mkdir: true, verify: true });
		expect(await readFile(asyncFile, "utf8")).toBe("hello");

		const syncFile = join(dir, "nested", "b.txt");
		writeFileAtomicSync(syncFile, "world", { mkdir: true, verify: true });
		expect(await readFile(syncFile, "utf8")).toBe("world");

		const jsonAsync = join(dir, "c.json");
		await writeJsonAtomic(jsonAsync, { a: 1 });
		expect(await readFile(jsonAsync, "utf8")).toBe('{\n  "a": 1\n}\n');

		const jsonSync = join(dir, "d.json");
		writeJsonAtomicSync(jsonSync, { b: 2 }, { indent: "\t" });
		expect(await readFile(jsonSync, "utf8")).toBe('{\n\t"b": 2\n}\n');
	});
});

describe("path-safety", () => {
	it("checks containment and rejects symlink escape", async () => {
		const rawRoot = await makeTempDir();
		const root = await realpath(rawRoot);
		const outside = await realpath(await makeTempDir());
		expect(isPathWithin(root, root)).toBe(true);
		expect(isPathWithin(join(root, "sub"), root)).toBe(true);
		expect(isPathWithin(`${root}-other`, root)).toBe(false);
		expect(isPathWithin("/tmp/sub", "/")).toBe(true);
		expect(isPathWithin(join(root, "sub"), `${root}/`)).toBe(true);
		expect(isPathWithin(`${root}/../other`, root)).toBe(false);

		const nested = await resolveTrustedPath(root, "a/b/c", "target");
		expect(nested).toBe(join(root, "a", "b", "c"));
		expect(await resolveTrustedPath(rawRoot, "a/b/c", "target")).toBe(join(rawRoot, "a", "b", "c"));
		await expect(resolveTrustedPath(root, "../escape", "target")).rejects.toThrow("must stay within");

		const link = join(root, "escape-link");
		await symlink(outside, link);
		await expect(assertNoSymlinkEscape(join(link, "new-dir"), root, "target")).rejects.toThrow(
			"traverses a symlink outside",
		);

		const dangling = join(root, "dangling-escape");
		await symlink(join(outside, "future-file.txt"), dangling);
		await expect(resolveTrustedPath(root, "dangling-escape", "target")).rejects.toThrow(
			"traverses a symlink outside",
		);
		await expect(resolveTrustedPath(root, "dangling-escape/nested", "target")).rejects.toThrow(
			"traverses a symlink outside",
		);
		expect(isPathWithin(canonicalizePathSync(dangling), root)).toBe(false);

		expect(await resolveTrustedDir(root, ".", "root")).toBe(root);
		expect(await resolveTrustedDir(rawRoot, ".", "root")).toBe(root);

		await expect(assertNoSymlinkSegments(root, "missing/dir", "env")).resolves.toBe(false);
		await expect(assertNoSymlinkSegments(root, "missing/dir", "env", { mustExist: true })).rejects.toThrow(
			"env not found",
		);
		await expect(assertNoSymlinkSegments(root, "escape-link/sub", "env")).rejects.toThrow(
			"Refusing to traverse symlink",
		);
		await expect(assertNoSymlinkSegments(root, "dangling-escape", "env")).rejects.toThrow(
			"Refusing to traverse symlink",
		);
		const regFile = join(root, "file.txt");
		await writeFile(regFile, "ok", "utf8");
		await expect(
			assertNoSymlinkSegments(root, "file.txt", "env", { requireDirectory: true }),
		).rejects.toThrow("env must be a directory");
		await expect(assertNoSymlinkSegments(root, "file.txt", "env", { verifyRealpath: true })).resolves.toBe(
			true,
		);
		await expect(assertNotSymlink(regFile)).resolves.toBeUndefined();
		await expect(assertNotSymlink(join(root, "nope.txt"))).resolves.toBeUndefined();
		await expect(assertNotSymlink(dangling, "custom symlink msg")).rejects.toThrow("custom symlink msg");
	});
});

describe("pi-settings", () => {
	it("expands home paths, resolves agent dir, picks settings with legacy tracking, and parses language", () => {
		expect(expandHome("~", "/home/alice")).toBe("/home/alice");
		expect(expandHome("~/foo", "/home/alice")).toBe(join("/home/alice", "foo"));
		expect(expandHome("~\\foo", "/home/alice")).toBe(join("/home/alice", "foo"));
		expect(expandHome("~otheruser", "/home/alice")).toBe("~otheruser");
		expect(expandHome("~", "")).toBe("~");
		expect(expandHome("~/foo", "")).toBe("~/foo");
		expect(expandHomePath("~")).toBe(homedir());
		expect(expandHomePath("~/Vault")).toBe(join(homedir(), "Vault"));
		expect(resolvePiAgentDir({})).toBe(join(homedir(), ".pi", "agent"));
		expect(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "~/custom-pi" })).toBe(join(homedir(), "custom-pi"));
		expect(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "/a" }, "~/override")).toBe(join(homedir(), "override"));
		expect(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "./local-agent" })).toBe(resolve("./local-agent"));

		const legacy: string[] = [];
		expect(
			pickSettingWithLegacy({
				env: { LEGACY_KEY: "old" },
				settings: {},
				key: "k",
				envName: "NEW_KEY",
				legacyName: "LEGACY_KEY",
				legacy,
			}),
		).toBe("old");
		expect(legacy).toEqual(["LEGACY_KEY"]);

		expect(
			pickSettingWithLegacy({
				env: { NEW_KEY: "fresh", LEGACY_KEY: "old" },
				settings: { k: "cfg" },
				key: "k",
				envName: "NEW_KEY",
				legacyName: "LEGACY_KEY",
				legacy,
			}),
		).toBe("fresh");
		expect(legacy).toEqual(["LEGACY_KEY"]);

		expect(parseReplyLanguage("zh-CN")).toBe("zh");
		expect(parseReplyLanguage("en-US")).toBe("en");
		expect(parseReplyLanguage("fr")).toBeNull();
		expect(parseReplyLanguage(null)).toBeNull();
	});
});

describe("text-safety hasControlChar", () => {
	it("rejects C0, DEL, and C1 by default and honors options", () => {
		expect(hasControlCharFromIndex).toBe(hasControlChar);
		expect(hasControlChar("clean text 123 中文")).toBe(false);
		expect(hasControlChar("a\x00b")).toBe(true);
		expect(hasControlChar("a\tb")).toBe(true);
		expect(hasControlChar("a\nb")).toBe(true);
		expect(hasControlChar("a\rb")).toBe(true);
		expect(hasControlChar("a\x1fb")).toBe(true);
		expect(hasControlChar("a\x7fb")).toBe(true);
		expect(hasControlChar("a\x80b")).toBe(true);
		expect(hasControlChar("a\x85b")).toBe(true);
		expect(hasControlChar("a\x9fb")).toBe(true);
		expect(hasControlChar("a\tb\nc\rd", { allowTabNewline: true })).toBe(false);
		expect(hasControlChar("a\x00b", { allowTabNewline: true })).toBe(true);
		expect(hasControlChar("a\x0bb", { allowTabNewline: true })).toBe(true);
		expect(hasControlChar("a\x7fb", { allowTabNewline: true })).toBe(true);
		expect(hasControlChar("a\x85b", { allowTabNewline: true })).toBe(true);
		expect(hasControlChar("a\u2028b")).toBe(false);
		expect(hasControlChar("a\u2028b", { includeLineSeparators: true })).toBe(true);
		expect(hasControlChar("a\u2029b", { allowTabNewline: true, includeLineSeparators: true })).toBe(true);
		expect(hasControlChar("a\nb", { allowTabNewline: true, includeLineSeparators: true })).toBe(false);
	});
});
