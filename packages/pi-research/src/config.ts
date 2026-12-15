import { isRecord } from "@gyoungwe/node-runtime/json-guard";
import { pickSettingWithLegacy } from "@gyoungwe/node-runtime/pi-settings";
import { type ExtraSourceDirDiagnostic, resolveExtraSourceDirs } from "./extra-source-dirs.js";

/**
 * Package configuration (docs/PI-EXTENSION-CONVENTIONS.md §1): the `"pi-research"` key of Pi
 * settings, overridden by `PI_RESEARCH_*` environment variables. Zotero keeps its own
 * third-party variable names (`ZOTERO_API_KEY` …).
 */

type Env = Readonly<Record<string, string | undefined>>;

/** Old Drone variable names, read until pi-research 2.0.0 (README "Configuration"). */
const LEGACY_ENV = Object.freeze({
	sourceDir: "DRONE_RESEARCH_SOURCE_DIR",
	contactEmail: "DRONE_CONTACT_EMAIL",
	replyLanguage: "DRONE_REPLY_LANGUAGE",
} as const);

const NEW_ENV = Object.freeze({
	sourceDir: "PI_RESEARCH_SOURCE_DIR",
	contactEmail: "PI_RESEARCH_CONTACT_EMAIL",
	replyLanguage: "PI_RESEARCH_REPLY_LANGUAGE",
} as const);

export type ResearchSettingKey = keyof typeof NEW_ENV;

export interface ZoteroSettings {
	apiKey?: string;
	libraryType?: string;
	libraryId?: string;
	localApiKey?: string;
	localServerId?: string;
}

/** The search model when neither setting nor variable names one (owner decision E2, 2026-12-03). */
export const DEFAULT_SEARCH_MODEL = "deepseek/deepseek-flash";

export interface ResearchConfig {
	sourceDir: string;
	/** Read-only global source directories allowed across workspaces (`pi-research.extraSourceDirs` + `PI_RESEARCH_EXTRA_SOURCE_DIRS`). */
	extraSourceDirs: string[];
	/** Non-fatal diagnostics for ignored or blocked `extraSourceDirs` entries. */
	extraSourceDirsDiagnostics: ExtraSourceDirDiagnostic[];
	/** "provider/model" that `web_search` asks to search the web. */
	searchModel: string;
	contactEmail?: string;
	replyLanguage?: string;
	zotero: ZoteroSettings;
	/** Legacy variable names that supplied a value; callers tell the user to rename them. */
	legacy: string[];
}

function record(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The merged Pi settings object (`pi.getSettings()`), or anything else read as empty. */
export function researchConfig(settings: unknown, env: Env = process.env): ResearchConfig {
	const own = record(record(settings)["pi-research"]);
	const legacy: string[] = [];
	const value = (key: ResearchSettingKey) =>
		pickSettingWithLegacy({
			env,
			settings: own,
			key,
			envName: NEW_ENV[key],
			legacyName: LEGACY_ENV[key],
			legacy,
		});
	const zotero = record(own.zotero);
	const resolvedExtra = resolveExtraSourceDirs(own.extraSourceDirs, env.PI_RESEARCH_EXTRA_SOURCE_DIRS);
	return {
		sourceDir: value("sourceDir") ?? "research-sources",
		extraSourceDirs: resolvedExtra.dirs,
		extraSourceDirsDiagnostics: resolvedExtra.diagnostics,
		searchModel: text(env.PI_RESEARCH_SEARCH_MODEL) ?? text(own.searchModel) ?? DEFAULT_SEARCH_MODEL,
		contactEmail: value("contactEmail"),
		replyLanguage: value("replyLanguage"),
		zotero: {
			apiKey: text(env.ZOTERO_API_KEY) ?? text(zotero.apiKey),
			libraryType: text(env.ZOTERO_LIBRARY_TYPE) ?? text(zotero.libraryType),
			libraryId: text(env.ZOTERO_LIBRARY_ID) ?? text(env.ZOTERO_USER_ID) ?? text(zotero.libraryId),
			localApiKey: text(env.ZOTERO_LOCAL_API_KEY) ?? text(zotero.localApiKey),
			localServerId: text(env.ZOTERO_LOCAL_SERVER_ID) ?? text(zotero.localServerId),
		},
		legacy,
	};
}

/** Environment value with the legacy name as fallback, for library callers without Pi settings. */
export function researchEnv(key: ResearchSettingKey, env: Env = process.env): string | undefined {
	return text(env[NEW_ENV[key]]) ?? text(env[LEGACY_ENV[key]]);
}
