import { describe, expect, it } from "vitest";
import { buildChildSettingsInit } from "../src/runtime/child-extensions.js";
import { disposeChildSession } from "../src/runtime/child-session.js";

describe("T881a-ext: pi-bots child settings inheritance", () => {
	it("preserves pi-* extension settings while excluding unapproved loader fields", () => {
		const parentSettings = {
			"pi-knowledge": { dir: "/isolated/vault", profile: "hybrid" },
			"pi-research": { zoteroMode: "local" },
			"pi-core": { language: "zh" },
			mcpServers: {
				allowed: { command: "node", args: ["ok.js"] },
				blocked: { command: "node", args: ["no.js"] },
			},
			extensions: ["/host/unapproved/ext.js"],
			skills: ["/host/unapproved/skills"],
			prompts: ["/host/unapproved/prompts"],
			themes: ["/host/unapproved/themes"],
			defaultModel: "secret-model",
		};

		const init = buildChildSettingsInit(
			{
				id: "scout",
				tools: ["read", "grep"],
				extensions: ["@gyoungwe/pi-knowledge"],
				mcpServers: ["allowed"],
			},
			parentSettings,
		);

		expect(init["pi-knowledge"]).toEqual({ dir: "/isolated/vault", profile: "hybrid" });
		expect(init["pi-research"]).toEqual({ zoteroMode: "local" });
		expect(init["pi-core"]).toEqual({ language: "zh" });
		expect(init.mcpServers).toEqual({ allowed: { command: "node", args: ["ok.js"] } });
		expect(init.packages).toEqual([{ source: "@gyoungwe/pi-knowledge", extensions: ["**/*.readonly.*"] }]);
		expect("extensions" in init).toBe(false);
		expect("skills" in init).toBe(false);
		expect("prompts" in init).toBe(false);
		expect("themes" in init).toBe(false);
		expect("defaultModel" in init).toBe(false);
	});
});

describe("T881a-ext: pi-bots child session_shutdown disposal", () => {
	it("emits session_shutdown before calling session.dispose()", async () => {
		const order: string[] = [];
		const events: unknown[] = [];
		await disposeChildSession(
			{
				extensionRunner: {
					emit: async (event: unknown) => {
						order.push("emit:start");
						events.push(event);
						await Promise.resolve();
						order.push("emit:end");
					},
				},
				dispose: () => {
					order.push("session.dispose");
				},
			},
			() => {
				order.push("unsub");
			},
		);

		expect(events).toEqual([{ type: "session_shutdown", reason: "quit" }]);
		expect(order).toEqual(["unsub", "emit:start", "emit:end", "session.dispose"]);
	});

	it("still calls session.dispose() when session_shutdown emit rejects", async () => {
		const order: string[] = [];
		await expect(
			disposeChildSession(
				{
					extensionRunner: {
						emit: async () => {
							order.push("emit:throw");
							throw new Error("shutdown listener failed");
						},
					},
					dispose: () => {
						order.push("session.dispose");
					},
				},
				() => {
					order.push("unsub");
				},
			),
		).rejects.toThrow("shutdown listener failed");

		expect(order).toEqual(["unsub", "emit:throw", "session.dispose"]);
	});
});
