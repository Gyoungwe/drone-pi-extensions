import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginNativeSession } from "@gyoungwe/plugin-api/native";
import type { PluginNativeSessionFacts } from "@gyoungwe/plugin-api/runtime";
import { afterEach, describe, expect, it } from "vitest";
import createDesktopRuntime from "../src/desktop/runtime.js";
import { ZOTERO_TOOL_EFFECTS } from "../src/desktop/zotero-tools.js";

const READ_TOOLS = [
	"research_search_sources",
	"research_read_source",
	"research_answer_sources",
	"research_status",
	"connector_list",
	"connector_get",
	"research_zotero_status",
];
const WRITE_TOOLS = [
	"research_deposit_research_note",
	"research_loop",
	"research_zotero_save",
	"research_zotero_update",
];
/** Host capabilities that only read; a read-only session is refused anything else at the broker. */
const READ_CAPABILITIES = new Set([
	"roots.describe",
	"files.stat",
	"files.list",
	"files.readText",
	"files.readBinary",
	"document.pdfText",
	"credentials.status",
	"network.read",
]);

/** The result fields these tests read. */
type Details = {
	hits: { path: string; source_id: string }[];
	source_count: number;
	citations: { uri: string }[];
	answer: string;
	connector: { reachable: boolean };
	reads: number;
	deposits: number;
};
type Tool = {
	name: string;
	drone?: { readOnly?: boolean };
	execute(...args: unknown[]): Promise<{ details: Details }>;
};

const temporary: string[] = [];
afterEach(async () => {
	for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});

/** A one-page PDF whose only text is `text`, with a correct cross-reference table. */
function pdf(text: string): Buffer {
	const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	];
	let body = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = body.length;
		body += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xref = body.length;
	body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
	body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(body, "latin1");
}

/** A Drone host as the managed process sees it: one granted files root, reads only, every call recorded. */
function readOnlyHost(rootPath: string) {
	const calls: string[] = [];
	const pdfPages: number[] = [];
	const missing = (path: string) => Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
	const at = async (input: { root: string; path: string }) => {
		if (input.root !== "workspace") throw new Error("unknown root");
		const path = join(rootPath, input.path);
		const info = await stat(path).catch(() => {
			throw missing(input.path);
		});
		return { path, info };
	};
	const call = async (name: string, input: unknown): Promise<unknown> => {
		calls.push(name);
		if (!READ_CAPABILITIES.has(name))
			throw new Error(`Plugin capability denied in a read-only session: ${name}`);
		if (name === "roots.describe")
			return [{ handle: "workspace", kind: "files", path: rootPath, access: "read" }];
		if (name === "credentials.status") return { slots: {} };
		if (name === "network.read") throw new Error("Zotero is not running");
		if (name === "document.pdfText") {
			// The host parses PDFs in its own sandbox; this stand-in reads the one text run of `pdf()`.
			const { base64, maxPages } = input as { base64: string; maxPages: number };
			pdfPages.push(maxPages);
			const [, text] = /\((.*)\) Tj/u.exec(Buffer.from(base64, "base64").toString("latin1")) ?? [];
			return { text: `[[page:1]]\n${text}\n`, pages: 1, partial: false };
		}
		const { path, info } = await at(input as { root: string; path: string });
		if (name === "files.stat")
			return {
				kind: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other",
				version: { size: info.size },
			};
		if (name === "files.list")
			return (await readdir(path, { withFileTypes: true })).map((entry) => ({
				name: entry.name,
				kind: entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "other",
			}));
		if (name === "files.readText") return { text: await readFile(path, "utf8") };
		return { base64: (await readFile(path)).toString("base64") };
	};
	return { calls, call, pdfPages };
}

/** Pi as the managed worker offers it: anything other than registerTool is refused, so hooks or commands would fail. */
function recordingPi() {
	const tools = new Map<string, Tool>();
	const pi = new Proxy(
		{ registerTool: (tool: Tool) => tools.set(tool.name, tool) },
		{
			get(target, name) {
				if (name in target) return target[name as keyof typeof target];
				throw new Error(`Unsupported native Pi API: ${String(name)}`);
			},
		},
	);
	return { pi, tools };
}

async function session(facts: PluginNativeSessionFacts, rootPath = "/nowhere") {
	const host = readOnlyHost(rootPath);
	const runtime = await createDesktopRuntime({
		applicationId: "child-test",
		signal: new AbortController().signal,
		resources: [],
		capabilities: { call: (name: string, input: unknown) => host.call(name, input) },
		events: { changed: () => undefined },
	});
	const native = (await runtime.createNativeSession?.(facts)) as PluginNativeSession;
	const { pi, tools } = recordingPi();
	await native.extension(pi as never);
	const context = { cwd: rootPath, sessionManager: { getSessionId: () => "child-session" } };
	const execute = (name: string, params: unknown) => {
		const tool = tools.get(name);
		if (!tool) throw new Error(`${name} is not registered`);
		return tool.execute("call", params, undefined, undefined, context);
	};
	return { native, tools, host, execute };
}

describe("pi-research in a host child session", () => {
	it("registers exactly the read tools, all declared read, and no write tool, hook or command", async () => {
		const child = await session({ kind: "child", readOnly: true, files: "read" });
		expect([...child.tools.keys()]).toEqual(READ_TOOLS);
		for (const tool of WRITE_TOOLS) expect(child.tools.has(tool)).toBe(false);
		for (const tool of child.tools.values()) expect(tool.drone?.readOnly).toBe(true);
		expect(child.native.toolEffects).toEqual(Object.fromEntries(READ_TOOLS.map((tool) => [tool, "read"])));
		expect(child.native.commandEffects).toEqual({});
		expect(child.native.eventEffects).toEqual({});
		expect(child.native.nativeOperations).toBeUndefined();
		expect(child.native.projection).toBeUndefined();
		expect(child.host.calls).toEqual([]);
	});

	it("a child without file access gets only the connector declarations and touches nothing", async () => {
		const child = await session({ kind: "child", readOnly: true, files: "none" });
		expect([...child.tools.keys()]).toEqual(["connector_list", "connector_get"]);
		expect(child.native.toolEffects).toEqual({ connector_list: "read", connector_get: "read" });
		await child.execute("connector_list", {});
		await child.execute("connector_get", { id: "zotero" });
		expect(child.host.calls).toEqual([]);
	});

	it("searches, reads and answers through host reads only, writing nothing into the workspace", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "research-child-")));
		temporary.push(root);
		await mkdir(join(root, "research-sources"));
		await writeFile(join(root, "research-sources", "a.md"), "---\ntitle: Alpha\n---\nOrchid evidence one.");
		await writeFile(join(root, "research-sources", "b.pdf"), pdf("Orchid evidence two"));
		const before = await readdir(root, { recursive: true });
		const child = await session({ kind: "child", readOnly: true, files: "read" }, root);

		const search = await child.execute("research_search_sources", { query: "Orchid" });
		expect(search.details.hits.map((hit: { path: string }) => hit.path)).toEqual(["a.md", "b.pdf"]);
		for (const hit of search.details.hits)
			await child.execute("research_read_source", { source_id: hit.source_id });
		const answer = await child.execute("research_answer_sources", { question: "What about orchids?" });
		expect(answer.details.source_count).toBe(2);
		expect(answer.details.citations[1].uri).toBe("b.pdf#page=1");
		expect(answer.details.answer).toContain("Orchid evidence two");
		expect((await child.execute("research_status", {})).details).toMatchObject({ reads: 2, deposits: 0 });
		const status = await child.execute("research_zotero_status", {});
		expect(status.details.connector.reachable).toBe(false);

		for (const name of child.host.calls) expect(READ_CAPABILITIES.has(name)).toBe(true);
		expect(child.host.calls).toContain("document.pdfText");
		// Search, read and answer each re-read the PDF to check its hash, always for the first 5 pages.
		expect(new Set(child.host.pdfPages)).toEqual(new Set([5]));
		expect(await readdir(root, { recursive: true })).toEqual(before);
	});

	it("refuses a source directory outside the workspace before any host read", async () => {
		const child = await session({ kind: "child", readOnly: true, files: "read" }, "/workspace");
		await expect(
			child.execute("research_search_sources", { query: "x", source_dir: "../etc" }),
		).rejects.toThrow("inside the current workspace");
		expect(child.host.calls).toEqual([]);
	});

	it("keeps the primary session's Zotero tools unchanged", async () => {
		for (const facts of [undefined, { kind: "primary", readOnly: false } as const]) {
			const primary = await session(facts as PluginNativeSessionFacts);
			expect([...primary.tools.keys()]).toEqual(Object.keys(ZOTERO_TOOL_EFFECTS));
			expect(primary.native.toolEffects).toEqual(ZOTERO_TOOL_EFFECTS);
			expect(Object.keys(primary.native.nativeOperations ?? {})).toEqual(["identify"]);
		}
	});

	it("declares read-only child sessions in the manifest", async () => {
		const manifest = JSON.parse(await readFile(new URL("../plugin.manifest.json", import.meta.url), "utf8"));
		expect(manifest.drone.nativeChildSessions).toBe("read-only");
		// The host offers document.pdfText only to packages that read under the session's permissions.
		expect(manifest.drone.workspaceRead).toBe("session");
		expect(manifest.entrypoints.desktopRuntime).toBe("./dist/desktop-runtime.mjs");
	});
});
