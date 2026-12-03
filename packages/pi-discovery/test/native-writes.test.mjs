import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HANDLE } from "../src/native-host.ts";
import { createNativeWrites } from "../src/native-writes.ts";

const roots = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** The full entry's write handler on a real journal directory with one live caller. */
async function writer() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "discovery-writes-")));
	roots.push(root);
	const state = join(root, ".pi", "pi-discovery");
	await mkdir(state, { recursive: true });
	const local = new AbortController();
	const caller = { root: state, explicit: false, signal: local.signal, context: {} };
	const writes = createNativeWrites({ events: { emit: () => undefined } }, () => ({}), {
		leaseDirectory: join(root, "leases"),
	});
	await writes.handler("state.reserve", { root: HANDLE, path: "" }, caller);
	const json = (value, expectedVersion) =>
		writes.handler("state.writeJson", { root: HANDLE, path: "plans.json", value, expectedVersion }, caller);
	return { json, local, writes, state, file: join(state, "plans.json") };
}

it("writes JSON with CAS readback and refuses a stale version", async () => {
	const { json, writes, file } = await writer();
	const first = await json([{ id: 1 }], null);
	expect(first).toMatchObject({ kind: "value", value: [{ id: 1 }] });
	const text = '[\n  {\n    "id": 1\n  }\n]\n';
	expect(await readFile(file, "utf8")).toBe(text);
	await expect(json([], null)).rejects.toThrow("Discovery state version conflict");
	await expect(json([], "0".repeat(64))).rejects.toThrow("Discovery state version conflict");
	expect(await readFile(file, "utf8")).toBe(text);
	await expect(json([], first.version)).resolves.toMatchObject({ value: [] });
	await writes.dispose();
});

it("rejects JSON over 1 MiB without touching the journal directory", async () => {
	const { json, writes, state } = await writer();
	await expect(json(["x".repeat(1024 * 1024)], null)).rejects.toThrow("Discovery JSON state exceeds 1 MiB");
	expect(await readdir(state)).toEqual([]);
	await writes.dispose();
});

it("an interrupted write leaves neither the target nor a temporary file", async () => {
	const { json, local, writes, state } = await writer();
	local.abort(new Error("interrupted"));
	await expect(json([], null)).rejects.toThrow("interrupted");
	expect(await readdir(state)).toEqual([]);
	await writes.dispose();
});
