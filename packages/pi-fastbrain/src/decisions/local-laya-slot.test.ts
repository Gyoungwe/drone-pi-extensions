import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLayaWorkerScriptPath } from "./local-laya-bridge.js";

const temps: string[] = [];
const prevEnv = process.env.DRONE_CORE_SLOT_DIR;

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

afterEach(() => {
	if (prevEnv === undefined) delete process.env.DRONE_CORE_SLOT_DIR;
	else process.env.DRONE_CORE_SLOT_DIR = prevEnv;
	while (temps.length > 0) {
		const dir = temps.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("resolveLayaWorkerScriptPath slot-first precedence", () => {
	it("prefers hot-update slot laya-worker over packaged resourcesPath", () => {
		const slotDir = makeTempDir("laya-slot-");
		const resDir = makeTempDir("laya-res-");
		const slotScript = join(slotDir, "laya-worker", "laya-local-worker.mjs");
		const resScript = join(resDir, "laya-worker", "laya-local-worker.mjs");
		mkdirSync(join(slotDir, "laya-worker"), { recursive: true });
		mkdirSync(join(resDir, "laya-worker"), { recursive: true });
		writeFileSync(slotScript, "// slot\n");
		writeFileSync(resScript, "// resources\n");

		expect(resolveLayaWorkerScriptPath({ slotDir, resourcesPath: resDir })).toBe(slotScript);

		process.env.DRONE_CORE_SLOT_DIR = slotDir;
		expect(resolveLayaWorkerScriptPath({ resourcesPath: resDir })).toBe(resScript);
	});

	it("falls back to packaged resourcesPath when slot lacks laya-worker", () => {
		const emptySlot = makeTempDir("laya-empty-slot-");
		const resDir = makeTempDir("laya-res-");
		const resScript = join(resDir, "laya-worker", "laya-local-worker.mjs");
		mkdirSync(join(resDir, "laya-worker"), { recursive: true });
		writeFileSync(resScript, "// resources\n");

		process.env.DRONE_CORE_SLOT_DIR = emptySlot;
		expect(resolveLayaWorkerScriptPath({ resourcesPath: resDir })).toBe(resScript);
	});
});
