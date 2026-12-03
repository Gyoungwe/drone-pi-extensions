import { describe, expect, it } from "vitest";
import { createSemanticSettingsApi, validateSemanticConfig } from "../src/core/semantic-settings.js";

const vaultId = "0123456789abcdef01234567";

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

	it("keeps LAN semantic providers remote while recognizing loopback IP literals", () => {
		for (const baseUrl of ["http://192.168.1.1", "http://10.0.0.2", "http://172.16.0.2"])
			expect(() => validateSemanticConfig({ provider: "ollama", baseUrl, model: "m" })).toThrow("HTTPS");
		for (const baseUrl of ["http://localhost", "http://127.255.255.255", "http://[::1]"])
			expect(() => validateSemanticConfig({ provider: "ollama", baseUrl, model: "m" })).not.toThrow();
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
});
