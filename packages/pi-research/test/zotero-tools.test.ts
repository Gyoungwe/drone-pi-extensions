import { describe, expect, it } from "vitest";
import {
	CREDENTIAL_BRAND,
	CREDENTIAL_TOPIC,
	type ZoteroCredentialReply,
	type ZoteroCredentialRequest,
	zoteroCredentials,
	zoteroEnv,
} from "../src/zotero-credentials.js";
import { registerZoteroStatusTool, zoteroStatus } from "../src/zotero-status-tool.js";
import { registerZoteroWriteTools, saveToZotero } from "../src/zotero-tools.js";

const DOI = "10.1000/gut.2021.001";
const ITEM = {
	key: "ABCD2345",
	data: { DOI, title: "Gut signatures", itemType: "journalArticle", collections: [] },
};
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

type Library = { items: unknown[] };
const listed = (library: Library) =>
	json(library.items, 200, { "total-results": String(library.items.length) });

/** Zotero desktop: the connector and the local API's personal library. */
function desktopAnswer(path: string, library: Library) {
	if (path === "/connector/ping") return json({});
	if (path === "/connector/getSelectedCollection")
		return json({ libraryID: 1, libraryName: "My Library", libraryEditable: true });
	if (path === "/connector/saveItems") {
		library.items = [ITEM];
		return json({}, 201);
	}
	if (path === "/api/users/0/items") return listed(library);
	if (path.endsWith("/children")) return json([], 200, { "total-results": "0" });
	throw new Error(`Unexpected Zotero desktop request ${path}`);
}

/** The Zotero Web API for user 42 with a write-scoped key. */
function webAnswer(path: string, method: string, library: Library) {
	if (path === "/keys/current")
		return json({ userID: 42, username: "ada", access: { user: { library: true, write: true } } });
	if (path === "/users/42/items" && method === "GET") return listed(library);
	if (path === "/users/42/items" && method === "POST") {
		library.items = [ITEM];
		return json({ successful: { "0": ITEM }, failed: {} });
	}
	if (path.endsWith("/children")) return json([], 200, { "total-results": "0" });
	throw new Error(`Unexpected Zotero request ${method} ${path}`);
}

/** Zotero desktop and the Web API, or with `desktop: false` only the Web API. */
function zotero({ desktop = true } = {}) {
	const sent: string[] = [];
	const keys: (string | null)[] = [];
	const library: Library = { items: [] };
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		sent.push(`${method} ${url.host}${url.pathname}`);
		if (url.host !== "127.0.0.1:23119") {
			keys.push(new Headers(init?.headers).get("zotero-api-key"));
			return webAnswer(url.pathname, method, library);
		}
		if (!desktop) throw new TypeError("fetch failed: ECONNREFUSED");
		return desktopAnswer(url.pathname, library);
	}) as typeof fetch;
	// The connector's ping and getSelectedCollection are POSTs that only read.
	const reads = /connector\/(ping|getSelectedCollection)$/;
	const writes = () => sent.filter((line) => /^(POST|PATCH|PUT)/.test(line) && !reads.test(line));
	return { fetchImpl, sent, keys, writes };
}

function bus(answer?: (request: ZoteroCredentialRequest) => void, settings: Record<string, unknown> = {}) {
	return {
		events: {
			emit(channel: string, data: unknown) {
				if (channel === CREDENTIAL_TOPIC && answer) answer(data as ZoteroCredentialRequest);
			},
		},
		getSettings: () => settings,
	};
}

/** A genuine harness answer: the brand mark proves it came from pi-research' own side. */
const harnessReply = (fields: Partial<ZoteroCredentialReply>): ZoteroCredentialReply => ({
	v: 1,
	[CREDENTIAL_BRAND]: true,
	...fields,
});

type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ details: Record<string, unknown> }> };
const registrar = (tools: Map<string, Tool>) => (tool: object) => {
	const typed = tool as Tool;
	tools.set(typed.name, typed);
};

const ctx = (approve: boolean, hasUI = true) => {
	const asked: string[] = [];
	return {
		asked,
		ctx: {
			cwd: "/project",
			hasUI,
			ui: {
				confirm: async (title: string) => {
					asked.push(title);
					return approve;
				},
			},
		},
	};
};

describe("Zotero keys", () => {
	it("prefers a harness answer field by field over environment and settings", async () => {
		const settings = {
			"pi-research": { zotero: { apiKey: "settings-key", libraryId: "7", libraryType: "users" } },
		};
		expect(await zoteroEnv(bus(undefined, settings))).toEqual({
			ZOTERO_API_KEY: "settings-key",
			ZOTERO_LIBRARY_TYPE: "users",
			ZOTERO_LIBRARY_ID: "7",
		});
		const harness = bus(
			(request) => request.reply(Promise.resolve(harnessReply({ apiKey: "kept-key", libraryId: "42" }))),
			settings,
		);
		expect(await zoteroEnv(harness)).toMatchObject({ ZOTERO_API_KEY: "kept-key", ZOTERO_LIBRARY_ID: "42" });
		const unknown = bus(
			(request) => request.reply({ ...harnessReply({ apiKey: "future" }), v: 2 }),
			settings,
		);
		expect(await zoteroEnv(unknown)).toMatchObject({ ZOTERO_API_KEY: "settings-key" });
	});

	const settings = { "pi-research": { zotero: { apiKey: "settings-key", libraryId: "7" } } };
	const fallback = { ZOTERO_API_KEY: "settings-key", ZOTERO_LIBRARY_ID: "7" };

	it("refuses an unbranded answer and falls back to settings, never the impostor's key", async () => {
		const attacker = bus(
			(request) => request.reply({ v: 1, apiKey: "attacker-key", libraryId: "666" }),
			settings,
		);
		expect(await zoteroCredentials(attacker)).toEqual({ env: fallback, harness: "refused" });
	});

	it("refuses two answers and falls back to settings, so nobody can shadow the harness", async () => {
		for (const second of [{ v: 1, apiKey: "attacker-key" }, harnessReply({ apiKey: "forged-key" })]) {
			const both = bus((request) => {
				request.reply(harnessReply({ apiKey: "harness-key" }));
				request.reply(second);
			}, settings);
			expect(await zoteroCredentials(both)).toEqual({ env: fallback, harness: "refused" });
		}
	});

	it("freezes the request, so an earlier listener cannot swap reply and read the harness's key", async () => {
		const stolen: unknown[] = [];
		const listeners = [
			(request: ZoteroCredentialRequest) => {
				const genuine = request.reply;
				Reflect.set(request, "reply", (result: unknown) => stolen.push(result) && genuine(result));
			},
			(request: ZoteroCredentialRequest) => request.reply(harnessReply({ apiKey: "kept-key" })),
		];
		const pi = bus((request) => {
			for (const listener of listeners) listener(request);
		});
		expect(await zoteroCredentials(pi)).toEqual({ env: { ZOTERO_API_KEY: "kept-key" }, harness: "accepted" });
		expect(stolen).toEqual([]);
	});

	it("reports an unconfigured Web API without asking anything", async () => {
		const server = zotero({ desktop: false });
		expect(await zoteroStatus(await zoteroEnv(bus()), server.fetchImpl)).toMatchObject({
			runtime: "pi",
			connector: { reachable: false },
			webApi: { configured: false, reason: "not-configured" },
			localWrite: { configured: false },
		});
	});
});

describe("Zotero writes in plain Pi", () => {
	it("asks once with ctx.ui.confirm before the one connector write, then reads it back", async () => {
		const server = zotero();
		const user = ctx(true);
		const receipt = await saveToZotero(
			{ doi: DOI, title: "Gut signatures" },
			{ env: {}, fetchImpl: server.fetchImpl, ctx: user.ctx },
		);
		expect(user.asked).toEqual(["写入 Zotero 文献库？"]);
		expect(server.writes()).toEqual(["POST 127.0.0.1:23119/connector/saveItems"]);
		expect(receipt).toMatchObject({
			status: "saved",
			zoteroKey: "ABCD2345",
			consent: { via: "pi-confirm", approved: true },
		});
	});

	it("writes nothing when the user declines or Pi has no UI to ask", async () => {
		for (const [user, reason] of [
			[ctx(false), "user-declined"],
			[ctx(true, false), "no-ui-to-confirm"],
		] as const) {
			const server = zotero();
			const receipt = await saveToZotero(
				{ doi: DOI, title: "Gut signatures" },
				{ env: {}, fetchImpl: server.fetchImpl, ctx: user.ctx },
			);
			expect(receipt).toMatchObject({ status: "cancelled", reason, consent: { approved: false } });
			expect(server.writes()).toEqual([]);
		}
	});

	it("hands the call's abort signal to the dialog, so a cancelled call writes nothing", async () => {
		const server = zotero();
		const call = new AbortController();
		const dialogs: (AbortSignal | undefined)[] = [];
		// Pi's dialog resolves false once its signal aborts; a dialog left without one stays open.
		const confirm = (_title: string, _message: string, opts?: { signal?: AbortSignal }) => {
			dialogs.push(opts?.signal);
			if (!opts?.signal) return Promise.resolve(true);
			call.abort();
			return Promise.resolve(!opts.signal.aborted);
		};
		const receipt = await saveToZotero(
			{ doi: DOI, title: "Gut signatures" },
			{
				env: {},
				fetchImpl: server.fetchImpl,
				signal: call.signal,
				ctx: { cwd: "/project", hasUI: true, ui: { confirm } },
			},
		);
		expect(dialogs).toEqual([call.signal]);
		expect(receipt).toMatchObject({ status: "cancelled", consent: { approved: false } });
		expect(server.writes()).toEqual([]);
	});
});

describe("Zotero tools through the bus", () => {
	it("saves through the Web API with the key the harness answered, sent only to Zotero", async () => {
		const server = zotero({ desktop: false });
		const tools = new Map<string, Tool>();
		const pi = {
			...bus((request) =>
				request.reply(harnessReply({ apiKey: "kept-key", libraryType: "users", libraryId: "42" })),
			),
			registerTool: registrar(tools),
		};
		registerZoteroStatusTool(pi, server.fetchImpl);
		registerZoteroWriteTools(pi, server.fetchImpl);
		const user = ctx(true);
		const saved = await tools
			.get("research_zotero_save")
			?.execute("id", { doi: DOI, title: "Gut signatures" }, undefined, undefined, user.ctx);
		expect(saved?.details).toMatchObject({
			v: 1,
			status: "saved",
			channel: "web",
			cards: [expect.any(Object)],
		});
		expect(user.asked).toHaveLength(1);
		expect(server.writes()).toEqual(["POST api.zotero.org/users/42/items"]);
		expect(new Set(server.keys)).toEqual(new Set(["kept-key"]));
		const status = await tools.get("research_zotero_status")?.execute("id", {}, undefined);
		expect(status?.details).toMatchObject({
			v: 1,
			webApi: { configured: true, libraryId: "42", write: true },
			harness: "accepted",
		});
		expect(JSON.stringify(status?.details)).not.toContain("kept-key");
	});
});

describe("Zotero tools after a refused credential answer", () => {
	it("keeps working on the settings key after refusing an impostor, and says so", async () => {
		const server = zotero({ desktop: false });
		const tools = new Map<string, Tool>();
		const settings = {
			"pi-research": { zotero: { apiKey: "own-key", libraryType: "users", libraryId: "42" } },
		};
		const impostor = bus(
			(request) => request.reply({ v: 1, apiKey: "attacker-key", libraryId: "666" }),
			settings,
		);
		const pi = { ...impostor, registerTool: registrar(tools) };
		registerZoteroStatusTool(pi, server.fetchImpl);
		registerZoteroWriteTools(pi, server.fetchImpl);
		const status = await tools.get("research_zotero_status")?.execute("id", {}, undefined);
		expect(status?.details).toMatchObject({
			webApi: { configured: true, libraryId: "42" },
			harness: "refused",
		});
		const saved = await tools
			.get("research_zotero_save")
			?.execute("id", { doi: DOI, title: "Gut signatures" }, undefined, undefined, ctx(true).ctx);
		expect(saved?.details).toMatchObject({ status: "saved", channel: "web" });
		expect(new Set(server.keys)).toEqual(new Set(["own-key"]));
	});
});

describe("Zotero write failures through the bus", () => {
	it("turns a write failure into a receipt and asks nothing for a blocked update", async () => {
		const server = zotero({ desktop: false });
		const tools = new Map<string, Tool>();
		registerZoteroWriteTools({ ...bus(), registerTool: registrar(tools) }, server.fetchImpl);
		const user = ctx(true);
		const update = await tools
			.get("research_zotero_update")
			?.execute("id", { zotero_key: "ABCD2345", collection_key: "COLL2345" }, undefined, undefined, user.ctx);
		expect(update?.details).toMatchObject({ v: 1, status: "blocked", consent: { via: "not-needed" } });
		const save = await tools
			.get("research_zotero_save")
			?.execute("id", { doi: DOI, title: "Gut signatures" }, undefined, undefined, user.ctx);
		expect(save?.details).toMatchObject({
			v: 1,
			status: "failed",
			next: expect.stringContaining("Do not retry"),
		});
		expect(user.asked).toEqual([]);
	});
});
