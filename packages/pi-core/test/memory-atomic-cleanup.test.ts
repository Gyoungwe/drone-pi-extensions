import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { atomicWrite } from "../src/memory/files.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("pi-core atomicWrite cleanup", () => {
	it("removes temporary file when rename fails against an existing directory", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-core-atomic-"));
		tempDirs.push(dir);
		const target = join(dir, "existing-dir");
		mkdirSync(target);

		expect(() => atomicWrite(target, "hello")).toThrow();
		const leftover = readdirSync(dir).filter((name) => name.includes(".tmp"));
		expect(leftover).toEqual([]);
	});
});
