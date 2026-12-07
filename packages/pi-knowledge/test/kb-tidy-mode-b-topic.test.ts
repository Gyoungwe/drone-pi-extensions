import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKnowledgeRuntime } from "../src/core/knowledge-runtime.js";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { createHostWrite } from "../src/extension/read-topic.js";
import { validateModeBPaths } from "../src/tidy/tidy-service.js";
import { attachedWriter, settingsConfig } from "./helpers/settings-config.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function createRuntimeWithVault(bindVault: boolean) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mode-b-topic-")));
	const config = settingsConfig(join(root, "state"));
	const runtime = createKnowledgeRuntime(config, createKnowledgeRuntimeHost(), attachedWriter(config));
	cleanups.push(
		() => runtime.dispose(),
		() => rm(root, { recursive: true, force: true }),
	);
	const source = join(root, "source-vault");
	const target = join(root, "target-vault");
	await mkdir(join(source, "wiki"), { recursive: true });
	await writeFile(join(source, "wiki/concept.md"), "---\ntype: concept\n---\n# Concept\nHello.\n");
	if (bindVault) {
		const boundDir = join(root, "bound-vault");
		await mkdir(boundDir, { recursive: true });
		await config.saveKnowledgeBinding({
			vault: boundDir,
			profile: "hybrid",
			depositMode: "verified",
			subagentPolicy: "none",
		});
	}
	return { root, source, target, hostWrite: createHostWrite(runtime) };
}

describe("pi-knowledge:tidy Mode B host topic actions", () => {
	it("rejects empty, relative, equal, or nested source/target paths", () => {
		expect(() => validateModeBPaths("", "/tmp/dst")).toThrow(/absolute path/i);
		expect(() => validateModeBPaths("relative/src", "/tmp/dst")).toThrow(/absolute path/i);
		expect(() => validateModeBPaths("/tmp/src", "relative/dst")).toThrow(/absolute path/i);
		expect(() => validateModeBPaths("/tmp/vault", "/tmp/vault")).toThrow(/distinct/i);
		expect(() => validateModeBPaths("/tmp/vault", "/tmp/vault/sub")).toThrow(/outside/i);
		expect(() => validateModeBPaths("/tmp/vault/sub", "/tmp/vault")).toThrow(/outside/i);
	});

	it("runs tidy.modeBPlan -> tidy.modeBApply -> tidy.modeBUndo when no Vault is bound yet", async () => {
		const { source, target, hostWrite } = await createRuntimeWithVault(false);
		const plan = (await hostWrite(
			"tidy",
			"modeBPlan",
			{ sourceVaultRoot: source, targetVaultRoot: target },
			null,
		)) as { planId: string; items: Array<{ targetRelPath: string }> };
		expect(plan.planId).toMatch(/^[0-9a-f]{64}$/);
		expect(plan.items.some((item) => item.targetRelPath === "Wiki/concept.md")).toBe(true);

		const applied = (await hostWrite(
			"tidy",
			"modeBApply",
			{ planId: plan.planId, targetVaultRoot: target },
			null,
		)) as { batchId: string; copiedMarkdown: number };
		expect(applied.copiedMarkdown).toBe(1);
		expect((await stat(join(target, "Wiki/concept.md"))).isFile()).toBe(true);

		const undone = (await hostWrite(
			"tidy",
			"modeBUndo",
			{ batchId: applied.batchId, targetVaultRoot: target },
			null,
		)) as { removed: number };
		expect(undone.removed).toBeGreaterThan(0);
		await expect(stat(join(target, "Wiki/concept.md"))).rejects.toThrow();
	});

	it("uses the bound Vault TidyStore when a Vault is already bound", async () => {
		const { source, target, hostWrite } = await createRuntimeWithVault(true);
		const applied = (await hostWrite(
			"tidy",
			"modeBApply",
			{ sourceVaultRoot: source, targetVaultRoot: target },
			null,
		)) as { batchId: string; copiedMarkdown: number };
		expect(applied.copiedMarkdown).toBe(1);

		// Bound Vault can locate and roll back the batch by batchId alone
		const undone = (await hostWrite("tidy", "modeBUndo", { batchId: applied.batchId }, null)) as {
			removed: number;
		};
		expect(undone.removed).toBeGreaterThan(0);
		await expect(stat(join(target, "Wiki/concept.md"))).rejects.toThrow();
	});
});
