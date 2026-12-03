import { expect, it } from "vitest";

// build.mjs uses this scan to keep write APIs out of the read-only entry; it is plain .mjs.
const scanPath = new URL("../scripts/write-scan.mjs", import.meta.url).href;
const { writeApiUses }: { writeApiUses(text: string): string[] } = await import(scanPath);

it("passes read-only fs imports and type-only imports", () => {
	expect(
		writeApiUses(
			[
				'import { lstat, open, readFile, realpath } from "node:fs/promises";',
				'import type { FileHandle } from "node:fs/promises";',
				'import type { DatabaseSync } from "node:sqlite";',
				'import { constants, type Stats } from "node:fs";',
			].join("\n"),
		),
	).toEqual([]);
});

it("names every write-capable import form", () => {
	const uses = writeApiUses(
		[
			'import { readFile, writeFile as put, copyFile } from "node:fs/promises";',
			'import { createWriteStream } from "fs";',
			'import { execFile } from "node:child_process";',
			'import { DatabaseSync } from "node:sqlite";',
			'import * as fs from "node:fs";',
			'import fsp from "node:fs/promises";',
			'const later = await import("node:fs");',
			'const cjs = require("child_process");',
		].join("\n"),
	);
	expect(uses.slice(0, 5)).toEqual([
		"writeFile",
		"copyFile",
		"createWriteStream",
		"execFile",
		"DatabaseSync",
	]);
	expect(uses).toHaveLength(9);
});
