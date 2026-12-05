import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadPiPackage } from "../../../scripts/pi-extension-load.mjs";
import { runStudioVerify } from "../src/verify.js";

describe("pi-studio package registration", () => {
	it("loads index.mjs and index.readonly.mjs together without conflicts and verifies built-in studio-create skill", async () => {
		const workDir = await mkdtemp(join(tmpdir(), "pi-studio-reg-"));
		const pkgRoot = resolve(import.meta.dirname, "..");
		try {
			const { tools } = await loadPiPackage(pkgRoot, workDir);
			const names = tools.map((tool) => tool.definition.name).sort();
			expect(names).toEqual(["studio_check", "studio_import", "studio_verify"]);
			for (const tool of tools) {
				expect(tool.definition.exposure).toBe("deferred");
			}
			const skillCheck = await runStudioVerify({
				targetKind: "skill",
				path: join(pkgRoot, "skills", "studio-create"),
			});
			expect(skillCheck.ok).toBe(true);
		} finally {
			await rm(workDir, { recursive: true, force: true });
		}
	});
});
