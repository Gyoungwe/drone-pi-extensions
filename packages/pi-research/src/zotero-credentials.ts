import { researchConfig, type ZoteroSettings } from "./config.js";

/**
 * Zotero keys (docs/PI-EXTENSION-CONVENTIONS.md §6). A harness that keeps keys answers the
 * `pi-research:credential` request; each field it returns wins. Without an answer the keys come
 * from Zotero's own environment variables, then from the `pi-research.zotero` settings.
 */

export const CREDENTIAL_TOPIC = "pi-research:credential";

export type CredentialPi = {
	events: { emit(channel: string, data: unknown): void };
	getSettings(): unknown;
};

/** The request payload (README "Events"). */
export interface ZoteroCredentialRequest {
	v: 1;
	service: "zotero";
	reply(result: ZoteroCredentialReply | Promise<ZoteroCredentialReply>): void;
}
export interface ZoteroCredentialReply extends ZoteroSettings {
	v: 1;
}

const FIELDS = ["apiKey", "libraryType", "libraryId", "localApiKey", "localServerId"] as const;

function answered(value: unknown): ZoteroSettings {
	const reply = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	if (reply.v !== 1) return {};
	const fields: ZoteroSettings = {};
	for (const field of FIELDS) {
		const text = reply[field];
		if (typeof text === "string" && text.trim()) fields[field] = text.trim();
	}
	return fields;
}

/** Asks the bus once; a synchronous reply (possibly a Promise) is the only answer counted. */
async function askHarness(pi: CredentialPi): Promise<ZoteroSettings> {
	let pending: Promise<unknown> | undefined;
	const request: ZoteroCredentialRequest = {
		v: 1,
		service: "zotero",
		reply: (result) => {
			pending ??= Promise.resolve(result);
		},
	};
	pi.events.emit(CREDENTIAL_TOPIC, request);
	return pending ? answered(await pending) : {};
}

/** The environment record the Zotero runtime reads; keys never leave this process. */
export async function zoteroEnv(pi: CredentialPi): Promise<Record<string, string>> {
	const merged: ZoteroSettings = { ...researchConfig(pi.getSettings()).zotero, ...(await askHarness(pi)) };
	const env: Record<string, string> = {};
	if (merged.apiKey) env.ZOTERO_API_KEY = merged.apiKey;
	if (merged.libraryType) env.ZOTERO_LIBRARY_TYPE = merged.libraryType;
	if (merged.libraryId) env.ZOTERO_LIBRARY_ID = merged.libraryId;
	if (merged.localApiKey) env.ZOTERO_LOCAL_API_KEY = merged.localApiKey;
	if (merged.localServerId) env.ZOTERO_LOCAL_SERVER_ID = merged.localServerId;
	return env;
}
