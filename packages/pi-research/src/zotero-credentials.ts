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

/**
 * Brand of a genuine answer: package name plus major version. The bus is shared with every
 * extension in the process, so a third-party extension could answer first and hand over its own
 * key (or steal the request). Only an answer carrying this brand is trusted.
 */
export const CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-research/credential@1");

/** The request payload (README "Events"). */
export interface ZoteroCredentialRequest {
	v: 1;
	service: "zotero";
	/** A harness passes a ZoteroCredentialReply (or a Promise of one); any extension can call it, so it takes anything. */
	reply(result: unknown): void;
}
export interface ZoteroCredentialReply extends ZoteroSettings {
	v: 1;
	readonly [CREDENTIAL_BRAND]: true;
}

const FIELDS = ["apiKey", "libraryType", "libraryId", "localApiKey", "localServerId"] as const;

function branded(value: unknown): value is ZoteroCredentialReply {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as Record<symbol, unknown>)[CREDENTIAL_BRAND] === true
	);
}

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

/** How the harness answered; a refused answer is dropped, so environment and settings still apply. */
export type HarnessAnswer = "none" | "accepted" | "refused";

/**
 * Asks the bus once. Exactly one branded answer is accepted: an unbranded or duplicated answer is
 * refused, so a third-party extension cannot hand over its own key or shadow the harness. The
 * request is frozen so an earlier listener cannot swap `reply` and read the harness's answer.
 */
async function askHarness(pi: CredentialPi): Promise<{ answer: HarnessAnswer; fields: ZoteroSettings }> {
	const replies: unknown[] = [];
	const request: ZoteroCredentialRequest = Object.freeze({
		v: 1,
		service: "zotero",
		reply: (result: unknown) => {
			replies.push(result);
		},
	});
	pi.events.emit(CREDENTIAL_TOPIC, request);
	if (!replies.length) return { answer: "none", fields: {} };
	const reply = await replies[0];
	if (replies.length > 1 || !branded(reply)) return { answer: "refused", fields: {} };
	return { answer: "accepted", fields: answered(reply) };
}

export async function zoteroEnv(pi: CredentialPi): Promise<Record<string, string>> {
	return (await zoteroCredentials(pi)).env;
}

/** The environment record the Zotero runtime reads, and how the harness answered; keys never leave this process. */
export async function zoteroCredentials(pi: CredentialPi) {
	const { answer, fields } = await askHarness(pi);
	const merged: ZoteroSettings = { ...researchConfig(pi.getSettings()).zotero, ...fields };
	const env: Record<string, string> = {};
	if (merged.apiKey) env.ZOTERO_API_KEY = merged.apiKey;
	if (merged.libraryType) env.ZOTERO_LIBRARY_TYPE = merged.libraryType;
	if (merged.libraryId) env.ZOTERO_LIBRARY_ID = merged.libraryId;
	if (merged.localApiKey) env.ZOTERO_LOCAL_API_KEY = merged.localApiKey;
	if (merged.localServerId) env.ZOTERO_LOCAL_SERVER_ID = merged.localServerId;
	return { env, harness: answer };
}
