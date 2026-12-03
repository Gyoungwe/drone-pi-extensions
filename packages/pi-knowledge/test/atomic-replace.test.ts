import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNodeCloudVault } from "../src/cloud/cloud-node.js";
import { createNodeTidyVault } from "../src/tidy/tidy-node.js";
import { settingsConfig } from "./helpers/settings-config.js";

// Only rename is wrapped, so a test can interrupt the replace after the temporary file is written.
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return { ...actual, rename: vi.fn(actual.rename) };
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const roots: string[] = [];
afterEach(async () => {
	vi.mocked(fs.rename).mockClear();
	await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function vaultWithNote() {
	const vault = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pi-knowledge-atomic-")));
	roots.push(vault);
	await fs.mkdir(join(vault, "Wiki"));
	await fs.writeFile(join(vault, "Wiki", "a.md"), "old");
	return { vault, target: join(vault, "Wiki", "a.md") };
}

function interruptNextRename() {
	vi.mocked(fs.rename).mockRejectedValueOnce(Object.assign(new Error("interrupted"), { code: "EIO" }));
}

describe("cloud and tidy replace", () => {
	it("cloud refuses a stale hash and leaves no temporary file when the rename is interrupted", async () => {
		const { vault, target } = await vaultWithNote();
		const config = settingsConfig(null);
		await config.saveKnowledgeBinding({ vault });
		const port = createNodeCloudVault(config);
		await expect(port.replaceFile(target, "new", { expectedHash: sha256("other") })).rejects.toMatchObject({
			code: "conflict",
		});
		expect(fs.rename).not.toHaveBeenCalled();
		interruptNextRename();
		await expect(port.replaceFile(target, "new", { expectedHash: sha256("old") })).rejects.toThrow(
			"interrupted",
		);
		expect(await fs.readFile(target, "utf8")).toBe("old");
		expect(await fs.readdir(join(vault, "Wiki"))).toEqual(["a.md"]);
	});

	it("tidy refuses a changed file and leaves no temporary file when the rename is interrupted", async () => {
		const { vault, target } = await vaultWithNote();
		const port = await createNodeTidyVault(vault);
		await expect(port.write("Wiki/a.md", "new", sha256("other"))).rejects.toThrow("Vault file changed");
		expect(fs.rename).not.toHaveBeenCalled();
		interruptNextRename();
		await expect(port.write("Wiki/a.md", "new", sha256("old"))).rejects.toThrow("interrupted");
		expect(await fs.readFile(target, "utf8")).toBe("old");
		expect(await fs.readdir(join(vault, "Wiki"))).toEqual(["a.md"]);
		await port.write("Wiki/a.md", "new", sha256("old"));
		expect(await fs.readFile(target, "utf8")).toBe("new");
	});
});
