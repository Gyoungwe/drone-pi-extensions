import { createDecisionStore } from "./decisions/store.js";
export type Mode = "local" | "jev" | null;
export function openConfig(agentDir: () => string) {
	const store = createDecisionStore(agentDir);
	async function read() {
		const s = await store.readSettings();
		const mode: Mode = s.enabled ? (s.engine === "laya-local" ? "local" : "jev") : null;
		return { mode, keySet: Boolean(await store.readKey()) };
	}
	return {
		read,
		async setMode(mode: Mode) {
			if (mode !== null && mode !== "jev" && mode !== "local") throw new Error("Invalid mode");
			await store.updateSettings((s) => ({
				...s,
				enabled: mode !== null,
				engine: mode === "local" ? "laya-local" : "typesafe-cloud",
			}));
			return read();
		},
		async setKey(key: string | null) {
			if (key === null) await store.clearKey();
			else {
				if (!key.trim()) throw new Error("Empty credential");
				await store.writeKey(key.trim());
			}
			return read();
		},
	};
}
