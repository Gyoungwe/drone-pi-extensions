/**
 * Library export (`"."` → `dist/lib.mjs`): the contract a host may compile against. It registers
 * nothing; the Pi entries are `dist/index.mjs` and `dist/index.readonly.mjs` (README "Contract").
 */

export {
	CREDENTIAL_BRAND,
	CREDENTIAL_TOPIC,
	type CredentialReply,
	type CredentialRequest,
} from "./cloud/cloud-config.js";
export { SETTINGS_KEY, UNCONFIGURED_HINT } from "./core/settings.js";
export { READ_TOPIC, REVIEW_TOPIC, TIDY_TOPIC, type TopicRequest } from "./extension/topic-request.js";
export type * from "./read/contract.js";
