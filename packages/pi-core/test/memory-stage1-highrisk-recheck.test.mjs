import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	forgetMemoryAsUser,
	MEMORY_LOCK_FILE,
	resolveMemoryProposal,
	saveMemoryAsUser,
	withMemoryDirLock,
} from "../src/lib.js";
import { openMemoryLayer } from "../src/memory/store.js";

const tempDirs = [];
afterEach(() => {
	while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function makeTempDir(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

describe("B1 regression: project symlink containment across memory dir, proposals, and migration", () => {
	it("refuses symlinked .pi/pi-core/memory on save and forget without writing outside project root", () => {
		const projectDir = makeTempDir("pi-core-b1-mem-proj-");
		const outsideDir = makeTempDir("pi-core-b1-mem-out-");
		const piCoreDir = join(projectDir, ".pi", "pi-core");
		mkdirSync(piCoreDir, { recursive: true });
		symlinkSync(outsideDir, join(piCoreDir, "memory"), "dir");

		expect(() =>
			saveMemoryAsUser(
				{ layer: "project", projectPath: projectDir },
				{ type: "project", name: "Escape attempt", body: "must not write outside" },
			),
		).toThrow(/Refusing symlinked project memory path/u);
		expect(readdirSync(outsideDir)).toEqual([]);
		expect(existsSync(join(piCoreDir, ".gitignore"))).toBe(false);

		const store = openMemoryLayer({ layer: "project", projectPath: projectDir }, { migrate: false });
		expect(() => store.forget("user", "project_escape-attempt.md")).toThrow(
			/Refusing symlinked project memory path/u,
		);
		expect(() => forgetMemoryAsUser({ layer: "project", projectPath: projectDir }, "any.md")).toThrow(
			/Refusing symlinked project memory path/u,
		);
		expect(readdirSync(outsideDir)).toEqual([]);
	});

	it("refuses symlinked .pi/pi-core in resolveMemoryProposal before locking or creating external dirs", () => {
		const projectDir = makeTempDir("pi-core-b1-prop-proj-");
		const outsideDir = makeTempDir("pi-core-b1-prop-out-");
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		symlinkSync(outsideDir, join(projectDir, ".pi", "pi-core"), "dir");

		expect(() =>
			resolveMemoryProposal({
				proposal: {
					traceId: "prop-symlink-1",
					name: "Should fail before lock",
					body: "Never create memory/ outside project root",
					suggestedType: "project",
				},
				choice: "project",
				projectPath: projectDir,
			}),
		).toThrow(/Refusing symlinked project memory path/u);

		expect(readdirSync(outsideDir)).toEqual([]);
		expect(existsSync(join(outsideDir, "memory"))).toBe(false);
	});

	it("refuses symlinked .pi/pi-core before legacy .pi/memory migration writes outside project root", () => {
		const projectDir = makeTempDir("pi-core-b1-mig-proj-");
		const outsideDir = makeTempDir("pi-core-b1-mig-out-");
		const legacyDir = join(projectDir, ".pi", "memory");
		mkdirSync(legacyDir, { recursive: true });
		writeFileSync(
			join(legacyDir, "project_old.md"),
			"---\nname: Old\ndescription: Old\ntype: project\n---\n\nlegacy content\n",
			"utf8",
		);
		symlinkSync(outsideDir, join(projectDir, ".pi", "pi-core"), "dir");

		expect(() => openMemoryLayer({ layer: "project", projectPath: projectDir })).toThrow(
			/Refusing symlinked project memory path/u,
		);
		expect(readdirSync(outsideDir)).toEqual([]);
	});
});

describe("B2 regression: withMemoryDirLock never retries or swallows errors thrown by fn()", () => {
	it.each(["EEXIST", "EPERM", "EACCES", "EBUSY"])(
		"executes fn() exactly once, releases .lock, and rethrows %s untouched",
		(code) => {
			const dir = makeTempDir(`pi-core-b2-${code.toLowerCase()}-`);
			let calls = 0;
			const boom = Object.assign(new Error(`business failure: ${code}`), { code });

			let caught;
			try {
				withMemoryDirLock(
					dir,
					() => {
						calls += 1;
						throw boom;
					},
					{ maxAttempts: 10, retryDelayMs: 1 },
				);
			} catch (error) {
				caught = error;
			}

			expect(calls).toBe(1);
			expect(caught).toBe(boom);
			expect(existsSync(join(dir, MEMORY_LOCK_FILE))).toBe(false);
		},
	);
});
