import {
	localServerId,
	probeZoteroConnector,
	webKeyAccess,
	zoteroLocalWriteConfig,
	zoteroWebApiConfig,
} from "./core/zotero-channels.js";
import { READ_ONLY_REMOTE, versionedResult } from "./tool-meta.js";
import { type CredentialPi, zoteroCredentials } from "./zotero-credentials.js";

/**
 * The read-only Zotero tool. It lives apart from the write tools so the read-only entry never
 * bundles the write runtime (docs/PI-EXTENSION-CONVENTIONS.md §5).
 */

export type ZoteroStatusPi = CredentialPi & { registerTool(tool: object): void };

/** What the Zotero tools can reach and where their keys come from; shared with the write tools. */
export const ZOTERO_LIMITS =
	"Saving goes through Zotero desktop (the connector) when it is running, otherwise through the Zotero Web API with ZOTERO_API_KEY and ZOTERO_LIBRARY_ID (environment, pi-research.zotero settings or a harness that keeps keys); never ask for a key in chat. Changing an existing item uses Zotero 10 local writes (ZOTERO_LOCAL_API_KEY with ZOTERO_LOCAL_SERVER_ID) or the Web API key.";

/** Whether the Web API key works for its library and may write there; never the key. */
async function webApiStatus(fetchImpl: typeof fetch, env: Record<string, string>, signal?: AbortSignal) {
	const config = zoteroWebApiConfig(env);
	if (!config.configured) return { configured: false, reason: "not-configured" };
	const library = { libraryType: config.libraryType, libraryId: config.libraryId };
	try {
		const access = await webKeyAccess({ fetchImpl, config, signal });
		return { configured: true, ...library, library: access.library, write: access.write };
	} catch (error) {
		return { configured: true, ...library, error: (error as Error).message };
	}
}

export async function zoteroStatus(
	env: Record<string, string>,
	fetchImpl: typeof fetch,
	signal?: AbortSignal,
) {
	const local = zoteroLocalWriteConfig(env);
	const serverId = local.configured ? await localServerId({ fetchImpl, signal }) : null;
	return {
		runtime: "pi",
		connector: await probeZoteroConnector({ fetchImpl, signal }),
		webApi: await webApiStatus(fetchImpl, env, signal),
		localWrite: {
			configured: local.configured,
			staleServer: Boolean(serverId && serverId !== local.serverId),
		},
		note: ZOTERO_LIMITS,
	};
}

/** The read-only entry's Zotero tool. */
export function registerZoteroStatusTool(pi: ZoteroStatusPi, fetchImpl: typeof fetch = fetch) {
	pi.registerTool({
		name: "research_zotero_status",
		label: "Zotero literature status",
		...READ_ONLY_REMOTE,
		description: `Read-only: report whether Zotero desktop is reachable and which write channels are available. ${ZOTERO_LIMITS}（检查Zotero文献库连接状态）`,
		parameters: { type: "object", properties: {}, additionalProperties: false },
		execute: async (_id: string, _params: unknown, signal?: AbortSignal) => {
			const { env, harness } = await zoteroCredentials(pi);
			// A refused harness answer falls back to environment and settings; say so instead of hiding it.
			return versionedResult({ ...(await zoteroStatus(env, fetchImpl, signal)), harness });
		},
	});
}
