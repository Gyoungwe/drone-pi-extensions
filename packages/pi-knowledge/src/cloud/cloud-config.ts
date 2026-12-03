import { SETTINGS_KEY } from "../core/settings.js";

/** Request topic for WebDAV credentials. The Drone harness answers from the keychain. */
export const CREDENTIAL_TOPIC = `${SETTINGS_KEY}:credential`;

export interface CloudCredential {
	readonly username: string;
	readonly password: string;
}

/** `{ v: 1, kind: "webdav", endpoint, reply }`; reply with `{ v: 1, username, password }` or null. */
export interface CredentialRequest {
	readonly v: 1;
	readonly kind: "webdav";
	readonly endpoint: string;
	reply(result: unknown): void;
}

export interface CloudSettings {
	readonly endpoint: string | null;
	readonly username: string | null;
	readonly password: string | null;
	readonly folder: string | null;
}

export interface EventBusLike {
	emit(topic: string, payload: unknown): void;
}

export const CLOUD_UNCONFIGURED_HINT =
	'WebDAV sync is not configured. Set { "pi-knowledge": { "webdav": { "endpoint": "https://dav.example", "username": "me" } } } and PI_KNOWLEDGE_WEBDAV_PASSWORD (or let the host answer pi-knowledge:credential).';

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** `pi-knowledge.webdav.*` with `PI_KNOWLEDGE_WEBDAV_*` environment overrides. */
export function cloudSettings(settings: unknown, env: NodeJS.ProcessEnv = process.env): CloudSettings {
	const root =
		settings && typeof settings === "object" ? (settings as Record<string, unknown>)[SETTINGS_KEY] : null;
	const own = root && typeof root === "object" ? (root as Record<string, unknown>).webdav : null;
	const value = (key: string): unknown =>
		own && typeof own === "object" ? (own as Record<string, unknown>)[key] : undefined;
	return {
		endpoint: text(env.PI_KNOWLEDGE_WEBDAV_ENDPOINT) ?? text(value("endpoint")),
		username: text(env.PI_KNOWLEDGE_WEBDAV_USERNAME) ?? text(value("username")),
		password: text(env.PI_KNOWLEDGE_WEBDAV_PASSWORD) ?? text(value("password")),
		folder: text(env.PI_KNOWLEDGE_WEBDAV_FOLDER) ?? text(value("folder")),
	};
}

function parseCredential(value: unknown): CloudCredential | null {
	if (value === null || value === undefined) return null;
	const record = value as Record<string, unknown>;
	if (typeof value !== "object" || record.v !== 1) return null;
	const username = text(record.username);
	const password = typeof record.password === "string" ? record.password : null;
	if (!username || password === null) throw new Error("pi-knowledge:credential reply is malformed");
	return { username, password };
}

/**
 * Ask the bus first; with no answer use settings or the environment. Returns null when
 * neither source has a password, so callers report "not configured".
 */
export async function resolveCredential(
	events: EventBusLike,
	settings: CloudSettings,
	endpoint: string,
): Promise<{ credential: CloudCredential; source: "bus" | "settings" } | null> {
	const replies: unknown[] = [];
	const request: CredentialRequest = {
		v: 1,
		kind: "webdav",
		endpoint,
		reply: (result) => replies.push(result),
	};
	events.emit(CREDENTIAL_TOPIC, request);
	if (replies.length > 1) throw new Error("More than one extension answered pi-knowledge:credential");
	if (replies.length === 1) {
		const credential = parseCredential(await replies[0]);
		if (credential) return { credential, source: "bus" };
	}
	if (settings.username && settings.password !== null)
		return { credential: { username: settings.username, password: settings.password }, source: "settings" };
	return null;
}
