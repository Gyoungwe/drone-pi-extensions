import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CREDENTIAL_TOPIC, cloudSettings, resolveCredential } from "../src/cloud/cloud-config.js";
import { createNodeCloudVault } from "../src/cloud/cloud-node.js";
import { runCloudAction } from "../src/cloud/cloud-service.js";
import { settingsConfig } from "./helpers/settings-config.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const tempRoot = async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-cloud-")));
	roots.push(root);
	return root;
};

function bus(answer?: (payload: { reply(value: unknown): void }) => void) {
	const emitted: unknown[] = [];
	return {
		emitted,
		emit(topic: string, payload: { reply(value: unknown): void }) {
			emitted.push(topic);
			answer?.(payload);
		},
	};
}

describe("WebDAV credentials", () => {
	const settings = cloudSettings(
		{ "pi-knowledge": { webdav: { endpoint: "https://dav.test", username: "me" } } },
		{},
	);

	it("asks pi-knowledge:credential first and uses the answer", async () => {
		const events = bus((payload) =>
			payload.reply(Promise.resolve({ v: 1, username: "host", password: "secret" })),
		);
		expect(await resolveCredential(events, settings, "https://dav.test")).toEqual({
			credential: { username: "host", password: "secret" },
			source: "bus",
		});
		expect(events.emitted).toEqual([CREDENTIAL_TOPIC]);
	});

	it("falls back to settings and the environment, then reports not configured", async () => {
		expect(await resolveCredential(bus(), settings, "https://dav.test")).toBeNull();
		const withPassword = cloudSettings(
			{ "pi-knowledge": { webdav: { endpoint: "https://dav.test", username: "me" } } },
			{ PI_KNOWLEDGE_WEBDAV_PASSWORD: "pw" },
		);
		expect(await resolveCredential(bus(), withPassword, "https://dav.test")).toEqual({
			credential: { username: "me", password: "pw" },
			source: "settings",
		});
	});

	it("refuses more than one answer", async () => {
		const events = bus((payload) => {
			payload.reply({ v: 1, username: "a", password: "1" });
			payload.reply({ v: 1, username: "b", password: "2" });
		});
		await expect(resolveCredential(events, settings, "https://dav.test")).rejects.toThrow("More than one");
	});

	it("reports an unconfigured endpoint readably without contacting a server", async () => {
		const config = settingsConfig(null);
		const status = await runCloudAction(
			{ config, events: bus(), settings: () => ({}), env: {} },
			{ action: "status" },
		);
		expect(status).toMatchObject({ status: "not_configured", hint: expect.stringContaining("webdav") });
		const sync = await runCloudAction(
			{ config, events: bus(), settings: () => ({}), env: {} },
			{ action: "probe" },
		);
		expect(sync).toMatchObject({ status: "failed", reason: "not_configured" });
	});
});

describe("node Vault port", () => {
	it("replaces only the expected bytes and refuses paths that escape the Vault", async () => {
		const root = await tempRoot();
		const vault = join(root, "Vault");
		await mkdir(join(vault, "Wiki"), { recursive: true });
		await writeFile(join(vault, "Wiki", "a.md"), "old");
		const config = settingsConfig(null);
		await config.saveKnowledgeBinding({ vault });
		const port = createNodeCloudVault(config);
		const note = await port.readNote(vault, "Wiki/a.md");
		const target = await port.containedFile(vault, "Wiki/a.md");
		await expect(port.replaceFile(target, "new", { expectedHash: "0".repeat(64) })).rejects.toMatchObject({
			code: "conflict",
		});
		await port.replaceFile(target, "new", { expectedHash: note.hash });
		expect(await readFile(target, "utf8")).toBe("new");
		expect(await port.createFileOnly(target, "again")).toBe(false);
		expect(await port.createFileOnly(await port.containedFile(vault, "Library/n/b.md"), "b")).toBe(true);
		await mkdir(join(root, "outside"));
		await symlink(join(root, "outside"), join(vault, "Projects"), "dir");
		await expect(port.containedFile(vault, "Projects/x.md")).rejects.toMatchObject({ code: "forbidden" });
	});
});
