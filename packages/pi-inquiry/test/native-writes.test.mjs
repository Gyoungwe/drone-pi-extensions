import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { it as base, expect } from "vitest";
import { canonicalId, HANDLES, selectRoot } from "../src/native-root.ts";
import { createNativeWrites } from "../src/native-writes.ts";
import { workspace } from "./helpers/fake-pi.ts";

const it = base.extend({
	// biome-ignore lint/correctness/noEmptyPattern: Vitest requires destructuring for fixtures without dependencies.
	dirs: async ({}, use) => {
		const dirs = await workspace();
		try {
			await use(dirs);
		} finally {
			await dirs.close();
		}
	},
});

/** One live caller on a real ledger directory, wired straight to the full entry's write handler. */
async function writer(dirs, confirm = async () => true) {
	await mkdir(join(dirs.cwd, ".pi", "pi-inquiry"), { recursive: true });
	const abort = new AbortController(),
		local = new AbortController();
	const caller = {
		root: await selectRoot(dirs.cwd, undefined),
		context: {
			cwd: dirs.cwd,
			hasUI: true,
			ui: { confirm },
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => "session-1" },
		},
		signal: AbortSignal.any([abort.signal, local.signal]),
		scope: {
			kind: "session",
			workspaceId: canonicalId(dirs.cwd),
			workspaceDirectory: dirs.cwd,
			sessionId: "session-1",
		},
	};
	const writes = createNativeWrites(() => abort.signal, dirs.leases);
	const call = (name, input) => writes.handler(name, input, caller);
	await call("state.reserve", { root: HANDLES.json, path: "" });
	const json = (value, expectedVersion) =>
		call("state.writeJson", { root: HANDLES.json, path: "ledger.json", value, expectedVersion });
	return { json, local, writes, file: join(caller.root.path, "ledger.json"), directory: caller.root.path };
}

it("writes JSON with CAS readback and refuses a stale version with ESTATECONFLICT", async ({ dirs }) => {
	const { json, writes, file } = await writer(dirs);
	const first = await json({ a: 1 }, null);
	expect(first).toMatchObject({ kind: "value", value: { a: 1 } });
	expect(await readFile(file, "utf8")).toBe('{\n  "a": 1\n}\n');
	await expect(json({ a: 2 }, null)).rejects.toMatchObject({ code: "ESTATECONFLICT" });
	await expect(json({ a: 2 }, "0".repeat(64))).rejects.toThrow(/version conflict/);
	expect(await readFile(file, "utf8")).toBe('{\n  "a": 1\n}\n');
	await expect(json({ a: 3 }, first.version)).resolves.toMatchObject({ value: { a: 3 } });
	await writes.dispose();
});

it("rejects JSON over 1 MiB before asking for approval", async ({ dirs }) => {
	let asked = 0;
	const { json, writes, directory } = await writer(dirs, async () => {
		asked += 1;
		return true;
	});
	asked = 0;
	await expect(json({ blob: "x".repeat(1024 * 1024) }, null)).rejects.toThrow(
		"Native Inquiry JSON metadata exceeds 1 MiB",
	);
	expect(asked).toBe(0);
	expect(await readdir(directory)).toEqual([]);
	await writes.dispose();
});

it("an interrupted write leaves neither the target nor a temporary file", async ({ dirs }) => {
	const holder = {};
	const { json, local, writes, directory } = await writer(dirs, async () => {
		holder.local?.abort(new Error("interrupted"));
		return true;
	});
	holder.local = local;
	await expect(json({ a: 1 }, null)).rejects.toThrow("interrupted");
	expect(await readdir(directory)).toEqual([]);
	await writes.dispose();
});

it("the read-only entry artifact imports no file write API", async () => {
	const bundle = await readFile(new URL("../dist/index.readonly.mjs", import.meta.url), "utf8");
	const imported = [...bundle.matchAll(/import\s*\{([^}]*)\}\s*from\s*"(?:node:)?fs(?:\/promises)?"/gu)]
		.flatMap((match) => match[1].split(","))
		.map((part) => part.trim().split(/\s+as\s+/u)[0]);
	expect(imported.length).toBeGreaterThan(0);
	for (const api of [
		"rename",
		"rm",
		"link",
		"unlink",
		"writeFile",
		"mkdir",
		"appendFile",
		"copyFile",
		"symlink",
	])
		expect(imported).not.toContain(api);
});
