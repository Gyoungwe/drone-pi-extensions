import { afterEach, describe, expect, it, vi } from "vitest";
import * as provider from "../src/core/semantic-provider.js";
import {
	createSemanticSettingsApi,
	type SemanticConfig,
	validateSemanticConfig,
} from "../src/core/semantic-settings.js";

const vaultId = "0123456789abcdef01234567";

const INVALID: Array<[string, Partial<SemanticConfig>]> = [
	["Unknown semantic setting", { provider: "ollama", extra: 1 } as Partial<SemanticConfig>],
	["enabled must be boolean", { provider: "ollama", enabled: "yes" as never }],
	["remoteConsent", { provider: "none", remoteConsent: true }],
	[
		"HTTPS",
		{
			provider: "ollama",
			baseUrl: "http://example.test",
			model: "m",
			remoteConsent: true,
			credentialEnv: "K",
		},
	],
	[
		"remoteConsent",
		{ provider: "openai-compatible", baseUrl: "https://e.test", model: "m", credentialEnv: "K" },
	],
	["timeoutMs", { provider: "ollama", baseUrl: "http://127.0.0.1", model: "m", timeoutMs: 100 }],
	["chunkChars", { provider: "ollama", baseUrl: "http://127.0.0.1", model: "m", chunkChars: 9_000 }],
];

afterEach(() => vi.unstubAllGlobals());

describe("semantic settings", () => {
	it("validates provider safety and preserves disabled defaults", () => {
		expect(validateSemanticConfig({})).toMatchObject({ enabled: false, provider: "none" });
		expect(() =>
			validateSemanticConfig({ provider: "openai-compatible", baseUrl: "http://example.test", model: "m" }),
		).toThrow("HTTPS");
		expect(() => validateSemanticConfig({ provider: "ollama", enabled: "false" as never })).toThrow(
			"enabled",
		);
	});

	it("allows loopback and LAN HTTP semantic providers while keeping remote providers HTTPS-only", () => {
		for (const baseUrl of [
			"http://localhost",
			"http://127.255.255.255",
			"http://[::1]",
			"http://192.168.1.1",
			"http://10.0.0.2",
			"http://172.16.0.2",
		])
			expect(() => validateSemanticConfig({ provider: "ollama", baseUrl, model: "m" })).not.toThrow();
		expect(() =>
			validateSemanticConfig({ provider: "ollama", baseUrl: "http://example.test", model: "m" }),
		).toThrow("HTTPS");
	});

	it("reads pi-knowledge.semantic, revision 0 when absent and a stable digest otherwise", async () => {
		expect(await createSemanticSettingsApi(() => undefined).readSemanticSettings(vaultId)).toMatchObject({
			revision: 0,
			enabled: false,
		});
		const config = { provider: "ollama", enabled: true, baseUrl: "http://127.0.0.1:11434", model: "e" };
		const first = await createSemanticSettingsApi(() => config).readSemanticSettings(vaultId);
		const again = await createSemanticSettingsApi(() => ({ ...config })).readSemanticSettings(vaultId);
		const changed = await createSemanticSettingsApi(() => ({ ...config, model: "f" })).readSemanticSettings(
			vaultId,
		);
		expect(first).toMatchObject({ enabled: true, provider: "ollama" });
		expect(first.revision).toBeGreaterThan(0);
		expect(again.revision).toBe(first.revision);
		expect(changed.revision).not.toBe(first.revision);
	});

	it("rejects a non-object setting instead of silently disabling search", async () => {
		await expect(createSemanticSettingsApi(() => "ollama").readSemanticSettings(vaultId)).rejects.toThrow(
			"pi-knowledge.semantic",
		);
	});

	it("rejects the same invalid configs on settings read and on provider requests", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		for (const [message, config] of INVALID) {
			await expect(createSemanticSettingsApi(() => config).readSemanticSettings(vaultId)).rejects.toThrow(
				message,
			);
			await expect(provider.embedTexts(config, ["x"])).rejects.toThrow(message);
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it("keeps one validator: the provider module does not own config validation", () => {
		expect(provider).not.toHaveProperty("validateSemanticConfig");
		expect(provider).not.toHaveProperty("ENV_NAME");
	});
});
