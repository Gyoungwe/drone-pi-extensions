import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	bindingRevision,
	createKnowledgeConfigApi,
	projectIdentity,
	vaultIdentity,
} from "../src/core/config.js";
import { resolveKnowledgeSettings, UNCONFIGURED_HINT } from "../src/core/settings.js";

let root: string;
let vault: string;

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "pi-knowledge-config-")));
	vault = join(root, "Vault");
	await mkdir(vault);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const source = (own: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) => ({
	settings: () => ({ "pi-knowledge": own }),
	env,
});

describe("pi-knowledge settings", () => {
	it("reads pi-knowledge.* with defaults and reports unconfigured without guessing a Vault", async () => {
		const settings = resolveKnowledgeSettings(source({}));
		expect(settings).toMatchObject({
			enabled: true,
			dir: null,
			reviewMode: "automatic",
			profile: "hybrid",
			depositMode: "verified",
			subagentPolicy: "read-local",
			legacy: [],
		});
		const config = createKnowledgeConfigApi(undefined, join(root, "data"), source({}));
		expect(await config.readKnowledgeBinding()).toBeNull();
		expect(UNCONFIGURED_HINT).toContain('"pi-knowledge"');
		expect(UNCONFIGURED_HINT).toContain("PI_KNOWLEDGE_DIR");
	});

	it("lets environment variables override settings, and settings override legacy names", () => {
		const settings = resolveKnowledgeSettings(
			source(
				{ dir: "/from/settings", reviewMode: "automatic" },
				{ PI_KNOWLEDGE_DIR: "/from/env", DRONE_REVIEW_MODE: "strict" },
			),
		);
		expect(settings.dir).toBe("/from/env");
		expect(settings.reviewMode).toBe("automatic");
		expect(settings.legacy).toEqual([]);
		expect(resolveKnowledgeSettings(source({}, { PI_KNOWLEDGE_REVIEW_MODE: "strict" })).reviewMode).toBe(
			"strict",
		);
	});

	it("honours and reports legacy DRONE_* names until the next major version", () => {
		const settings = resolveKnowledgeSettings(
			source({}, { DRONE_REVIEW_MODE: "strict", DRONE_RESEARCH_WORKBENCH_ROOT: "/legacy/root" }),
		);
		expect(settings.reviewMode).toBe("strict");
		expect(settings.researchRoot).toBe("/legacy/root");
		expect(settings.legacy).toEqual(["DRONE_RESEARCH_WORKBENCH_ROOT", "DRONE_REVIEW_MODE"]);
	});

	it("expands ~ and rejects invalid choices with the settings key in the message", () => {
		expect(resolveKnowledgeSettings(source({ dir: "~/Vault" })).dir).toMatch(/[/\\]Vault$/);
		expect(() => resolveKnowledgeSettings(source({ reviewMode: "loose" }))).toThrow(
			"pi-knowledge.reviewMode must be one of",
		);
	});
});

describe("pi-knowledge settings precedence and enabled flag", () => {
	it("keeps explicit settings values ahead of legacy env vars and reads settings once", () => {
		let calls = 0;
		const emptyOverride = resolveKnowledgeSettings({
			settings: () => {
				calls += 1;
				return { "pi-knowledge": { reviewMode: "" } };
			},
			env: { DRONE_REVIEW_MODE: "strict" },
		});
		expect(calls).toBe(1);
		expect(emptyOverride.reviewMode).toBe("automatic");
		expect(emptyOverride.legacy).toEqual([]);
		expect(() =>
			resolveKnowledgeSettings(source({ reviewMode: 42 }, { DRONE_REVIEW_MODE: "strict" })),
		).toThrow("pi-knowledge.reviewMode must be one of");
	});

	it("supports pi-knowledge.enabled and PI_KNOWLEDGE_ENABLED precedence to disable Vault availability", async () => {
		const disabled = resolveKnowledgeSettings(source({ enabled: false, dir: vault }));
		expect(disabled.enabled).toBe(false);
		expect(disabled.dir).toBeNull();

		for (const off of ["0", "false", "off", "FALSE"]) {
			const envOff = resolveKnowledgeSettings(
				source({ enabled: true, dir: vault }, { PI_KNOWLEDGE_ENABLED: off }),
			);
			expect(envOff.enabled).toBe(false);
			expect(envOff.dir).toBeNull();
		}
		for (const on of ["1", "true", "on", "TRUE"]) {
			const envOn = resolveKnowledgeSettings(
				source({ enabled: false, dir: vault }, { PI_KNOWLEDGE_ENABLED: on }),
			);
			expect(envOn.enabled).toBe(true);
			expect(envOn.dir).toBe(vault);
		}

		const legacy = join(root, "legacy-disabled");
		await mkdir(legacy);
		await writeFile(join(legacy, "binding.json"), JSON.stringify({ version: 1, vault }));
		const config = createKnowledgeConfigApi(
			undefined,
			join(root, "data"),
			source({ enabled: false, dir: vault }, { DRONE_KNOWLEDGE_DIR: legacy }),
		);
		expect(config.settings().enabled).toBe(false);
		expect(config.settings().dir).toBeNull();
		expect(await config.readKnowledgeBinding()).toBeNull();
	});
});

describe("knowledge binding", () => {
	it("derives the binding from pi-knowledge.dir with the former vaultId algorithm", async () => {
		const config = createKnowledgeConfigApi(
			undefined,
			join(root, "data"),
			source({ dir: vault, depositMode: "rich" }),
		);
		const binding = await config.readKnowledgeBinding();
		expect(binding).toMatchObject({
			version: 1,
			vault,
			vaultId: vaultIdentity(vault),
			revision: bindingRevision([vault, "hybrid", "rich", "read-local"]),
			profile: "hybrid",
			depositMode: "rich",
			subagentPolicy: "read-local",
		});
		expect(binding?.vaultId).toMatch(/^[a-f0-9]{24}$/);
		expect(config.knowledgeDirectory()).toBe(join(root, "data"));
	});

	it("reports a missing configured Vault readably", async () => {
		const config = createKnowledgeConfigApi(undefined, null, source({ dir: join(root, "missing") }));
		await expect(config.readKnowledgeBinding()).rejects.toThrow("Configured knowledge Vault does not exist");
	});

	it("scopes reads to the binding and rejects a changed directory", async () => {
		const own: Record<string, unknown> = { dir: vault };
		const config = createKnowledgeConfigApi(undefined, null, source(own));
		const binding = await config.readKnowledgeBinding();
		if (!binding) throw new Error("expected a binding");
		expect(await config.withKnowledgeBinding(binding, () => config.readKnowledgeBinding())).toEqual(binding);
		const other = join(root, "Other");
		await mkdir(other);
		own.dir = other;
		await expect(config.withKnowledgeBinding(binding, () => "unreachable")).rejects.toThrow("changed");
	});

	it("keeps owners independent", async () => {
		const other = join(root, "Other");
		await mkdir(other);
		const first = createKnowledgeConfigApi(undefined, join(root, "a"), source({ dir: vault }));
		const second = createKnowledgeConfigApi(undefined, join(root, "b"), source({ dir: other }));
		const firstBinding = await first.readKnowledgeBinding();
		if (!firstBinding) throw new Error("expected a binding");
		await first.withKnowledgeBinding(firstBinding, async () => {
			expect((await second.readKnowledgeBinding())?.vault).toBe(other);
		});
	});

	it("reads the Vault recorded by a legacy DRONE_KNOWLEDGE_DIR state directory", async () => {
		const legacy = join(root, "legacy-state");
		await mkdir(legacy);
		await writeFile(join(legacy, "binding.json"), JSON.stringify({ version: 1, vault }));
		const config = createKnowledgeConfigApi(undefined, null, source({}, { DRONE_KNOWLEDGE_DIR: legacy }));
		expect((await config.readKnowledgeBinding())?.vault).toBe(vault);
		expect(config.settings().legacy).toEqual(["DRONE_KNOWLEDGE_DIR"]);
		const configured = createKnowledgeConfigApi(
			undefined,
			null,
			source({ dir: join(root, "Vault") }, { DRONE_KNOWLEDGE_DIR: legacy }),
		);
		// The Vault comes from `dir`, but the old state directory is still migrated.
		expect((await configured.readKnowledgeBinding())?.vault).toBe(vault);
		expect(configured.settings().legacyStateDir).toBe(legacy);
	});

	it("derives stable project identities", () => {
		expect(projectIdentity(join(root, "My project"))).toMatch(/^my-project-[a-f0-9]{10}$/);
		expect(projectIdentity(join(root, "ignored"), "project-a")).toBe("project-a");
	});
});
