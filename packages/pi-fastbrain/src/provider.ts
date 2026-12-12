import { createProvider } from "@earendil-works/pi-ai";
import { classify } from "@earendil-works/pi-ai/api/typesafe-system-one";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { LOCAL_LAYA_MODEL_ID } from "./decisions/local-laya-manifest.js";
import { isObj } from "./decisions/parser.js";
import { createDecisionStore, JEV_MODEL_ALIAS, JEV_OFFICIAL_BASE_URL } from "./decisions/store.js";
import { type LocalLayaRuntime, resolveDecisionTarget } from "./decisions/target.js";

type Store = ReturnType<typeof createDecisionStore>;
type Settings = Awaited<ReturnType<Store["readSettings"]>>;
const ref = (s: Settings) =>
	s.engine === "laya-local"
		? { provider: "laya-local", model: LOCAL_LAYA_MODEL_ID }
		: { provider: "pi-fastbrain", model: s.selectedModel ?? JEV_MODEL_ALIAS };
function makeProvider(provider: string, model: string, store: Store, localLaya: LocalLayaRuntime) {
	return createProvider({
		id: provider,
		name: "Pi Fastbrain",
		baseUrl: "https://fastbrain.invalid",
		auth: {
			apiKey: {
				name: "Extension-managed",
				resolve: async () => ({ auth: { apiKey: "extension-managed" }, source: "pi-fastbrain" }),
			},
		},
		models: [
			{
				type: "classifier",
				baseUrl: "https://fastbrain.invalid",
				id: model,
				name: model,
				api: "typesafe-system-one",
				provider,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 64000,
			},
		],
		classifiers: {
			"typesafe-system-one": {
				classify: async (m, context, options) => {
					const saved = await store.readSettings();
					if (!saved.enabled || ref(saved).provider !== provider || ref(saved).model !== model)
						throw Error("Inactive classifier");
					const target = await resolveDecisionTarget({
						store,
						settings: saved,
						localLaya,
						baseUrl: JEV_OFFICIAL_BASE_URL,
					});
					if (!target) throw Error("Classifier unavailable");
					const { apiKey, baseUrl } = target.endpoint;
					return classify({ ...m, id: model, baseUrl, headers: undefined }, context, {
						signal: options?.signal,
						apiKey,
						maxRetries: 0,
						fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
					});
				},
			},
		},
	});
}
/** Only public metadata reaches the registry. Resolve the real key at call time, pin the endpoint and transport. */
export function registerClassifier(pi: ExtensionAPI, agentDir: () => string, localLaya: LocalLayaRuntime) {
	const store = createDecisionStore(agentDir);

	let settings: Settings | undefined;
	let current: string | undefined;
	const stop = pi.events.on("pi-fastbrain:classifier/v1", (raw) => {
		if (!isObj(raw) || raw.v !== 1 || typeof raw.answer !== "function") return;
		raw.answer(settings ? { jev: { ...ref(settings), ...settings.points } } : {});
	});
	const refresh = async () => {
		const next = await store.readSettings();
		const { provider, model } = ref(next);
		const enabled =
			next.enabled &&
			(next.engine === "laya-local"
				? (await localLaya.getStatus()).installed
				: Boolean(await store.readKey()));
		if (current && (!enabled || current !== provider || !settings || ref(settings).model !== model)) {
			pi.unregisterProvider(current);
			current = undefined;
		}
		settings = enabled ? next : undefined;
		if (!enabled || current) return;
		pi.registerProvider(makeProvider(provider, model, store, localLaya));
		current = provider;
	};
	return { refresh, stop, enabled: () => Boolean(settings) };
}
