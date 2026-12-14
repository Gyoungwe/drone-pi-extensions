import type {
	DecisionCorpusClearResult,
	DecisionCorpusExportMode,
	DecisionCorpusExportResult,
	DecisionCorpusStats,
	DecisionPointsConfig,
} from "./contracts.js";
import { createDecisionCorpusStore } from "./decisions/corpus-store.js";
import { createDecisionStore } from "./decisions/store.js";

export type Mode = "local" | "jev" | null;
export type {
	DecisionCorpusClearResult,
	DecisionCorpusExportMode,
	DecisionCorpusExportResult,
	DecisionCorpusStats,
	DecisionPointsConfig,
};

export function openConfig(agentDir: () => string) {
	const store = createDecisionStore(agentDir);
	const corpus = createDecisionCorpusStore(agentDir);
	async function read() {
		const s = await store.readSettings();
		const mode: Mode = s.enabled ? (s.engine === "laya-local" ? "local" : "jev") : null;
		return { mode, keySet: Boolean(await store.readKey()) };
	}
	async function readSettings() {
		const s = await store.readSettings();
		const mode: Mode = s.enabled ? (s.engine === "laya-local" ? "local" : "jev") : null;
		return {
			mode,
			keySet: Boolean(await store.readKey()),
			points: s.points,
			corpusCaptureEnabled: s.corpusCaptureEnabled,
			corpusDir: corpus.corpusDir(),
		};
	}
	return {
		read,
		readSettings,
		async setMode(mode: Mode) {
			if (mode !== null && mode !== "jev" && mode !== "local") throw new Error("Invalid mode");
			await store.updateSettings((s) => ({
				...s,
				enabled: mode !== null,
				engine: mode === "local" ? "laya-local" : "typesafe-cloud",
			}));
			return read();
		},
		async setPoints(patch: Partial<DecisionPointsConfig>) {
			await store.updateSettings((s) => ({
				...s,
				points: { ...s.points, ...patch },
			}));
			return readSettings();
		},
		async setCorpusCaptureEnabled(enabled: boolean) {
			await store.updateSettings((s) => ({
				...s,
				corpusCaptureEnabled: enabled === true,
			}));
			return readSettings();
		},
		async setKey(key: string | null) {
			if (key === null) await store.clearKey();
			else {
				if (!key.trim()) throw new Error("Empty credential");
				await store.writeKey(key.trim());
			}
			return read();
		},
		corpusDir: () => corpus.corpusDir(),
		getCorpusStats: () => corpus.getStats(),
		exportCorpus: (mode: DecisionCorpusExportMode, destPath: string) => corpus.exportToFile(mode, destPath),
		clearCorpus: () => corpus.clear(),
	};
}
