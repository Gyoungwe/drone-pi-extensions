import { normalizeZoteroDoi } from "./core/zotero-identity.js";
import {
	describeZoteroSavePlan,
	describeZoteroUpdatePlan,
	executeZoteroSave,
	executeZoteroUpdate,
	localServerId,
	prepareZoteroSave,
	prepareZoteroUpdate,
	probeZoteroConnector,
	receiptWithoutUpdate,
	receiptWithoutWrite,
	webKeyAccess,
	zoteroLocalWriteConfig,
	zoteroWebApiConfig,
} from "./core/zotero-write-runtime.js";
import { CHANGES_REMOTE, READ_ONLY_REMOTE, versionedResult, WRITES_REMOTE } from "./tool-meta.js";
import { type CredentialPi, zoteroEnv } from "./zotero-credentials.js";
import { zoteroLiteratureCard } from "./zotero-literature-card.js";
import { ZOTERO_SAVE_PARAMETERS, ZOTERO_UPDATE_PARAMETERS } from "./zotero-tool-parameters.js";

/**
 * Zotero tools in plain Pi: requests go straight to Zotero desktop (127.0.0.1:23119) or the Zotero
 * Web API. Each write asks the user once with Pi's own `ctx.ui.confirm`; no host asks again.
 */

export type ZoteroPi = CredentialPi & { registerTool(tool: object): void };
type Confirm = (title: string, message: string) => Promise<boolean>;
type Ctx = { cwd: string; hasUI?: boolean; ui?: { confirm: Confirm } };
type Params = Record<string, unknown>;
type WriteOptions = { env: Record<string, string>; fetchImpl: typeof fetch; signal?: AbortSignal; ctx: Ctx };

const LIMITS =
	"Saving goes through Zotero desktop (the connector) when it is running, otherwise through the Zotero Web API with ZOTERO_API_KEY and ZOTERO_LIBRARY_ID (environment, pi-research.zotero settings or a harness that keeps keys); never ask for a key in chat. Changing an existing item uses Zotero 10 local writes (ZOTERO_LOCAL_API_KEY with ZOTERO_LOCAL_SERVER_ID) or the Web API key.";
const NEXT_AFTER_FAILURE =
	"Do not retry automatically. Inspect Zotero or ask the user before any further write.";

/** The one question before a write; without a UI (print mode) nothing is written. */
async function ask(ctx: Ctx, title: string, message: string) {
	if (!ctx.hasUI || !ctx.ui) return { approved: false, reason: "no-ui-to-confirm" };
	const approved = await ctx.ui.confirm(title, message);
	return { approved, reason: approved ? null : "user-declined" };
}

export async function saveToZotero(params: Params, { env, fetchImpl, signal, ctx }: WriteOptions) {
	const plan = await prepareZoteroSave(params, { fetchImpl, env, signal });
	let receipt: Record<string, unknown>;
	let consent: Record<string, unknown> = { via: "not-needed" };
	if (plan.action !== "create") receipt = receiptWithoutWrite(plan);
	else {
		const answer = await ask(ctx, "写入 Zotero 文献库？", describeZoteroSavePlan(plan));
		consent = { via: "pi-confirm", approved: answer.approved };
		receipt = answer.approved
			? await executeZoteroSave(plan, { fetchImpl, env, signal })
			: receiptWithoutWrite({ ...plan, action: "cancelled", reason: answer.reason });
	}
	receipt.consent = consent;
	if (receipt.status === "reused" && params.attachment_url)
		receipt.update = "The item already exists, so nothing was changed.";
	receipt.next = receipt.zoteroKey
		? `research_deposit_knowledge type=paper zotero_key=${receipt.zoteroKey} doi=${receipt.doi}, then research_verify_literature.`
		: NEXT_AFTER_FAILURE;
	return receipt;
}

export async function updateInZotero(params: Params, { env, fetchImpl, signal, ctx }: WriteOptions) {
	const plan = await prepareZoteroUpdate(params, { fetchImpl, env, cwd: ctx.cwd, signal });
	if (plan.action !== "update") return { ...receiptWithoutUpdate(plan), consent: { via: "not-needed" } };
	const answer = await ask(ctx, "修改 Zotero 条目？", describeZoteroUpdatePlan(plan));
	const consent = { via: "pi-confirm", approved: answer.approved };
	if (!answer.approved)
		return { ...receiptWithoutUpdate({ ...plan, action: "cancelled", reason: answer.reason }), consent };
	return { ...(await executeZoteroUpdate(plan, { fetchImpl, env, signal })), consent };
}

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
		note: LIMITS,
	};
}

/** A failed write becomes a receipt the model can read; cancellation still aborts the call. */
async function literatureResult(
	pending: Promise<Record<string, unknown>>,
	source: string,
	params: Params,
	signal?: AbortSignal,
) {
	const receipt = await pending.catch((error: unknown) => {
		if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
		return {
			status: "failed",
			doi: normalizeZoteroDoi(params.doi),
			error: `${error instanceof Error ? error.name : "Error"}: Zotero write failed.`.slice(0, 200),
			next: NEXT_AFTER_FAILURE,
		};
	});
	signal?.throwIfAborted();
	const card = zoteroLiteratureCard(receipt, source, Date.now());
	return versionedResult(card ? { ...receipt, cards: [card] } : receipt, receipt);
}

/** The read-only entry's Zotero tool. */
export function registerZoteroStatusTool(pi: ZoteroPi, fetchImpl: typeof fetch = fetch) {
	pi.registerTool({
		name: "research_zotero_status",
		label: "Zotero literature status",
		...READ_ONLY_REMOTE,
		description: `Read-only: report whether Zotero desktop is reachable and which write channels are available. ${LIMITS}`,
		parameters: { type: "object", properties: {}, additionalProperties: false },
		execute: async (_id: string, _params: unknown, signal?: AbortSignal) =>
			versionedResult(await zoteroStatus(await zoteroEnv(pi), fetchImpl, signal)),
	});
}

/** The full entry's Zotero tools; each write asks the user once. */
export function registerZoteroWriteTools(pi: ZoteroPi, fetchImpl: typeof fetch = fetch) {
	const options = async (ctx: Ctx, signal?: AbortSignal) => ({
		env: await zoteroEnv(pi),
		fetchImpl,
		signal,
		ctx,
	});
	pi.registerTool({
		name: "research_zotero_save",
		label: "Save one paper to Zotero",
		...WRITES_REMOTE,
		description: `Write ONE bibliographic item into the user's Zotero library, keyed by exact DOI. Dedups by DOI first (an existing item is reused, nothing is written); otherwise asks the user once, writes once and reads the item back by DOI. Never deletes, merges or retries; never ask the user for confirmation in chat. ${LIMITS}`,
		parameters: ZOTERO_SAVE_PARAMETERS,
		execute: async (
			_id: string,
			params: Params,
			signal: AbortSignal | undefined,
			_update: unknown,
			ctx: Ctx,
		) =>
			literatureResult(
				saveToZotero(params ?? {}, await options(ctx, signal)),
				"research_zotero_save",
				params ?? {},
				signal,
			),
	});
	pi.registerTool({
		name: "research_zotero_update",
		label: "Update an existing Zotero item",
		...CHANGES_REMOTE,
		description: `Change ONE existing item in the user's Zotero library (collection, PDF link, local PDF). Identify it by zotero_key or exact DOI; asks the user once before writing, then reads the item back. Never deletes or retries. Without a write channel it returns status=blocked with the reason; never ask for a key in chat. ${LIMITS}`,
		parameters: ZOTERO_UPDATE_PARAMETERS,
		execute: async (
			_id: string,
			params: Params,
			signal: AbortSignal | undefined,
			_update: unknown,
			ctx: Ctx,
		) =>
			literatureResult(
				updateInZotero(params ?? {}, await options(ctx, signal)),
				"research_zotero_update",
				params ?? {},
				signal,
			),
	});
}
