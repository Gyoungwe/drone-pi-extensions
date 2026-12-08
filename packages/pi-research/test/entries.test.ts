import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { researchConfig } from "../src/config.js";
import * as lib from "../src/lib.js";
import { fakePi } from "./fake-pi.js";

const READ_ONLY = [
	"research_search_sources",
	"research_read_source",
	"research_read_pdf_pages",
	"research_answer_sources",
	"research_status",
	"connector_list",
	"connector_get",
	"research_zotero_status",
	"web_search",
	"fetch_content",
	"literature_search",
	"literature_fulltext",
	"citation_verify",
];
const WEB = new Set([
	"web_search",
	"fetch_content",
	"literature_search",
	"literature_fulltext",
	"citation_verify",
]);
const ZOTERO = new Set(["research_zotero_status", "research_zotero_save", "research_zotero_update"]);
const FULL = [
	"research_deposit_research_note",
	"research_loop",
	"research_zotero_save",
	"research_zotero_update",
];

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function cwd() {
	const directory = await mkdtemp(join(tmpdir(), "research-entries-"));
	directories.push(directory);
	return directory;
}

it("splits every tool into exactly one entry, the read-only one carrying only readers", async () => {
	const pi = fakePi({ cwd: await cwd() });
	expect([...pi.owners].filter(([, owner]) => owner === "readonly").map(([name]) => name)).toEqual(READ_ONLY);
	expect([...pi.owners].filter(([, owner]) => owner === "full").map(([name]) => name)).toEqual(FULL);
	for (const [name, tool] of pi.tools) {
		expect(tool.annotations?.readOnlyHint, name).toBe(pi.owners.get(name) === "readonly");
		expect(tool.exposure, name).toBe("deferred");
		expect(tool.namespace?.name, name).toBe(
			ZOTERO.has(name) ? "domain.knowledge-base" : "domain.literature-web",
		);
		expect(tool, name).not.toHaveProperty("drone");
	}
	expect(pi.tools.get("research_zotero_update")?.annotations).toMatchObject({ destructiveHint: true });
	expect(pi.tools.get("research_zotero_status")?.annotations).toMatchObject({ openWorldHint: true });
	for (const name of WEB) expect(pi.tools.get(name)?.annotations).toMatchObject({ openWorldHint: true });
});

it("reads the search model from settings when web_search runs", async () => {
	const settings = { "pi-research": { searchModel: "nobody/none" } };
	const pi = fakePi({ cwd: await cwd(), settings });
	const ctx = {
		modelRegistry: { find: () => undefined, hasConfiguredAuth: () => false, complete: () => undefined },
	};
	const result = await pi.tools.get("web_search")?.execute("id", { query: "q" }, undefined, undefined, ctx);
	expect(result?.details).toMatchObject({ status: "not-configured", searchModel: "nobody/none" });
});

it("loads each entry alone without the other", async () => {
	expect([...fakePi({ cwd: await cwd(), entries: "readonly" }).tools.keys()]).toEqual(READ_ONLY);
	expect([...fakePi({ cwd: await cwd(), entries: "full" }).tools.keys()]).toEqual(FULL);
});

it("keeps the library free of extension factories", () => {
	expect(lib).not.toHaveProperty("default");
	expect(typeof lib.createResearchLoop).toBe("function");
	expect(lib.READ_TOPIC).toBe("pi-research:read");
	expect(lib.CREDENTIAL_TOPIC).toBe("pi-research:credential");
	expect(lib.PDF_RENDER_TOPIC).toBe("pi-research:render-pdf-pages");
	expect(lib.CONTEXT_EVICTED_TOPIC).toBe("pi-research:host.context-evicted");
});

it("bundles no write-capable filesystem API into the read-only entry", async () => {
	const bundle = await readFile(join(import.meta.dirname, "..", "dist", "index.readonly.mjs"), "utf8");
	const imported = new Set<string>();
	for (const [, names] of bundle.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']node:fs(?:\/promises)?["']/gu))
		for (const name of names.split(",").map((item) => item.trim().split(/\s+as\s+/u)[0])) imported.add(name);
	// `open` can write through its handle, so it counts as a write API here.
	for (const name of ["writeFile", "appendFile", "rename", "rm", "rmdir", "mkdir", "open", "unlink"])
		expect(imported.has(name), `the read-only entry must not import ${name}`).toBe(false);
	expect(bundle).not.toMatch(/from\s*["']node:child_process["']/u);
});

it("reads settings below PI_RESEARCH_* and reports the legacy names it fell back to", () => {
	const settings = { "pi-research": { sourceDir: "papers", contactEmail: "lab@example.org" } };
	expect(researchConfig({})).toMatchObject({ sourceDir: "research-sources", legacy: [] });
	expect(researchConfig(settings, {})).toMatchObject({
		sourceDir: "papers",
		contactEmail: "lab@example.org",
	});
	expect(researchConfig(settings, { PI_RESEARCH_SOURCE_DIR: "env" }).sourceDir).toBe("env");
	expect(researchConfig({}, { DRONE_RESEARCH_SOURCE_DIR: "old", DRONE_REPLY_LANGUAGE: "zh" })).toMatchObject({
		sourceDir: "old",
		replyLanguage: "zh",
		legacy: ["DRONE_RESEARCH_SOURCE_DIR", "DRONE_REPLY_LANGUAGE"],
	});
	expect(researchConfig(settings, { DRONE_RESEARCH_SOURCE_DIR: "old" })).toMatchObject({
		sourceDir: "papers",
		legacy: [],
	});
});

it("tells the user once per session to rename a legacy variable", async () => {
	const previous = process.env.DRONE_CONTACT_EMAIL;
	process.env.DRONE_CONTACT_EMAIL = "old@example.org";
	try {
		const pi = fakePi({ cwd: await cwd() });
		await pi.fire("session_start");
		expect(pi.notified).toEqual([expect.stringContaining("DRONE_CONTACT_EMAIL")]);
	} finally {
		if (previous === undefined) delete process.env.DRONE_CONTACT_EMAIL;
		else process.env.DRONE_CONTACT_EMAIL = previous;
	}
});
