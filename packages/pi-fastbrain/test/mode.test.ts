import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openConfig } from "../src/config.js";
import { readStatus } from "../src/decisions/status.js";

it("requires explicit mode and keeps credentials private", async () => {
	const root = await mkdtemp(join(tmpdir(), "fastbrain-"));
	try {
		const cfg = openConfig(() => root);
		expect(await cfg.read()).toEqual({ mode: null, keySet: false });
		const key = randomUUID();
		await cfg.setKey(key);
		expect(await cfg.read()).toEqual({ mode: null, keySet: true });
		await cfg.setMode("local");
		expect(await cfg.read()).toEqual({ mode: "local", keySet: true });
		expect(await readStatus(root)).toEqual(await cfg.read());
		const dir = join(root, "pi-fastbrain");
		expect((await stat(join(dir, "credentials.json"))).mode & 0o777).toBe(0o600);
		expect((await readFile(join(dir, "decision-model.json"), "utf8")).includes(key)).toBe(false);
		await cfg.setMode("jev");
		expect((await cfg.read()).mode).toBe("jev");
		await cfg.setKey(null);
		await cfg.setMode(null);
		expect(await cfg.read()).toEqual({ mode: null, keySet: false });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
