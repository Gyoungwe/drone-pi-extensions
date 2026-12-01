import { createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKnowledgeIndexRuntime } from "../src/core/index-runtime.js";
import { createLocalKnowledgeIndexFiles } from "../src/core/index-runtime-local.js";
import type { KnowledgeIndexTransport } from "../src/core/index-runtime-ports.js";
import type { HealthFinding, HealthReport } from "../src/core/kb-health-catalog.js";

/**
 * T700 — the read-only Vault health check. A synthetic Vault carries one sample of every category
 * (GBK, CRLF, Logseq and Notion exports included); the check runs with the Vault made read-only.
 */

type Request = <T>(op: string, args?: Record<string, unknown>) => Promise<T>;

const GBK = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xca, 0xbc, 0xc7]); // 中文笔记
const gbkNote = () =>
	Buffer.concat([
		Buffer.from("# "),
		GBK,
		Buffer.from("\n\n"),
		...Array(20).fill(Buffer.concat([GBK, Buffer.from(" line\n")])),
	]);

const VAULT: Record<string, string | Buffer> = {
	"wiki/lower.md": "# Lower\n",
	"Library/Papers/big.md": `# Big\n\n${"x".repeat(1024 * 1024)}`,
	"Library/old.markdown": "# Old\n",
	"Projects/My Project/hidden.md": "# Hidden\n",
	"Projects/alpha/crlf.md": "# Alpha CRLF\r\n\r\nbody\r\n",
	"Top.md": "# Top\n",
	"Library/A/Dup.md": "# Dup A\n\nfirst body\n",
	"Library/B/Dup.md": "# Dup B\n\nsecond body\n",
	"Library/Index.md": "# Library Index\n",
	"Wiki/Index.md": "# Wiki Index\n",
	"Projects/alpha/Context.md": "# Alpha Context\n",
	"Projects/beta/Context.md": "# Beta Context\n",
	"Projects/beta/Dup.md": "# Dup Beta\n\nthird body\n",
	"Library/Methods/links.md": [
		"# Links",
		"[[Nowhere]] [[Dup]] [[Top]] [[Library/A/Dup]] [[Library/Gone]]",
		"[[../up]] ![[missing.png]] ![[fig.png]] ![[Library/A/Dup]]",
		"[other](other/b.md) [web](https://example.org/a.md)",
		"",
	].join("\n"),
	"Attachments/fig.png": "png",
	"Library/Papers/PMC7022188.md": "plain words only\n",
	"Library/Methods/bad-yaml.md": "---\ntitle: Bad\n\tnested: 1\n---\n# Bad yaml\n",
	"Library/Methods/unclosed.md": "---\ntitle: Open\n# Never closed\n",
	"Library/Methods/anchor.md": "---\nbase: &a 1\ncopy: *a\n---\n# Anchor\n",
	"Library/Papers/one.md": "---\ndoi: 10.1000/xyz\n---\n# One\n\nfirst\n",
	"Library/Papers/two.md": "---\ndoi: 10.1000/XYZ\n---\n# Two\n\nsecond\n",
	"Library/Methods/copy-a.md": "# Same\n\nidentical body text\n",
	"Library/Methods/copy-b.md": "# Same\n\nidentical body text\n",
	"Library/Methods/bom.md": "\uFEFF# Bom\n",
	"Library/Methods/gbk.md": gbkNote(),
	"logseq/bak/pages/old.md": "# Backup\n",
	"pages/a%2Fb.md": "title:: Namespaced\n- tags:: x\n\n# Namespaced\n",
	"Notion/Page 0123456789abcdef0123456789abcdef.md": "# Notion page\n\n[next](Other%20Page.md)\n",
};

const fixture: { root: string; vault: string; request: Request; close: () => Promise<void> } = {
	root: "",
	vault: "",
	request: () => Promise.reject(new Error("The runtime is not open")),
	close: async () => undefined,
};

async function snapshot(directory: string, prefix = ""): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		const info = await stat(path).catch(() => null);
		if (entry.isDirectory()) out.push(...(await snapshot(path, `${prefix}${entry.name}/`)));
		else if (info?.isFile()) {
			const hash = createHash("sha256")
				.update(await readFile(path))
				.digest("hex");
			out.push(`${prefix}${entry.name}:${info.mtimeMs}:${hash}`);
		} else out.push(`${prefix}${entry.name}`);
	}
	return out.sort();
}

async function setWritable(directory: string, writable: boolean): Promise<void> {
	for (const entry of await readdir(directory, { withFileTypes: true }))
		if (entry.isDirectory()) await setWritable(join(directory, entry.name), writable);
	await chmod(directory, writable ? 0o755 : 0o555);
}

async function openRuntime(): Promise<void> {
	let receive: Parameters<KnowledgeIndexTransport["onMessage"]>[0] | null = null;
	let next = 0;
	const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	const runtime = await createKnowledgeIndexRuntime(
		{ database: join(fixture.root, "state", "index.sqlite"), backgroundReconcile: false },
		{ ...createLocalKnowledgeIndexFiles(fixture.vault), watch: null },
		{
			onMessage: (handler) => {
				receive = handler;
			},
			close: () => undefined,
			send(message: { id?: number; error?: string; result?: unknown }) {
				const waiting = message.id === undefined ? undefined : pending.get(message.id);
				if (!waiting || message.id === undefined) return;
				pending.delete(message.id);
				if (message.error) waiting.reject(new Error(message.error));
				else waiting.resolve(message.result);
			},
		},
	);
	fixture.request = async <T>(op: string, args: Record<string, unknown> = {}) => {
		const id = ++next;
		const response = new Promise<T>((resolve, reject) =>
			pending.set(id, { resolve: resolve as (value: unknown) => void, reject }),
		);
		if (!receive) throw new Error("The runtime never registered a message handler");
		await receive({ id, op, args });
		return response;
	};
	fixture.close = () => runtime.close();
	await fixture.request("reconcile", { force: true });
}

const health = (args: Record<string, unknown> = {}) =>
	fixture.request<HealthReport>("health", { limit: 100, ...args });
const reasonsAt = (items: HealthFinding[], path: string) =>
	items.filter((item) => item.path === path).map((item) => item.reason);

beforeAll(async () => {
	fixture.root = await realpath(await mkdtemp(join(tmpdir(), "kb-health-")));
	fixture.vault = join(fixture.root, "Vault");
	for (const [path, content] of Object.entries(VAULT)) {
		await mkdir(dirname(join(fixture.vault, path)), { recursive: true });
		await writeFile(join(fixture.vault, path), content);
	}
	await symlink(join(fixture.vault, "Top.md"), join(fixture.vault, "Library/link.md"));
	await openRuntime();
});

afterAll(async () => {
	await fixture.close();
	await setWritable(fixture.vault, true);
	await rm(fixture.root, { recursive: true, force: true });
});

describe("knowledge health check", () => {
	it("reports every category, whole-Vault counts and one consequence per finding, without writing", async () => {
		const before = await snapshot(fixture.vault);
		await setWritable(fixture.vault, false);
		const report = await health({ project: "alpha" });
		await setWritable(fixture.vault, true);
		expect(await snapshot(fixture.vault)).toEqual(before);

		expect(report.schema).toBe("knowledge-health/1");
		for (const count of Object.values(report.counts)) expect(count).toBeGreaterThan(0);
		expect(report.total).toBe(Object.values(report.counts).reduce((sum, count) => sum + count, 0));
		for (const item of report.items) {
			expect(item.consequence.length).toBeGreaterThan(4);
			expect(["yes", "no", "bulk-move"]).toContain(item.autoFix);
		}
		const items = report.items;
		expect(reasonsAt(items, "wiki")).toEqual(["reserved-case"]);
		expect(items.find((item) => item.path === "wiki")?.consequence).toBe(
			"规范目录大小写不对，整棵子树不进索引",
		);
		expect(reasonsAt(items, "Library/Papers/big.md")).toEqual(["too-large"]);
		expect(reasonsAt(items, "Library/link.md")).toEqual(["symlink"]);
		expect(reasonsAt(items, "Library/old.markdown")).toEqual(["non-md-extension"]);
		expect(items.find((item) => item.path === "Projects/My Project")).toMatchObject({
			category: "invisible",
			reason: "project-folder",
			detail: "1 notes",
			autoFix: "bulk-move",
		});
	});

	it("classifies broken links and leaves resolvable links and attachment embeds alone", async () => {
		const links = (await health({ category: "broken-link" })).items.filter(
			(item) => item.path === "Library/Methods/links.md",
		);
		expect(links.map(({ reason, detail }) => `${reason}:${detail}`).sort()).toEqual([
			"ambiguous-link:Dup",
			"missing-embed:missing.png",
			"relative-markdown-link:other/b.md",
			"relative-wikilink:../up",
			"root-note-link:Top",
			"unresolved-link:Library/Gone",
			"unresolved-link:Nowhere",
		]);
		expect(links.every((item) => item.line === 2 || item.line === 3 || item.line === 4)).toBe(true);
	});
});

describe("knowledge health note contents", () => {
	it("finds duplicate names, untitled notes, frontmatter failures and suspected duplicates", async () => {
		const { items } = await health();
		expect(
			items.find((item) => item.path === "Library/A/Dup.md" && item.reason === "duplicate-name")?.related,
		).toEqual(["Library/B/Dup.md"]);
		// Canonical sibling navigation notes (Index.md / Context.md) are not ambiguous bare-link duplicates.
		expect(reasonsAt(items, "Library/Index.md")).not.toContain("duplicate-name");
		expect(reasonsAt(items, "Wiki/Index.md")).not.toContain("duplicate-name");
		// Project-scoped caller does not see another project's path in `related`.
		const alphaItems = (await health({ project: "alpha" })).items;
		expect(
			alphaItems.find((item) => item.path === "Library/A/Dup.md" && item.reason === "duplicate-name")
				?.related,
		).toEqual(["Library/B/Dup.md"]);
		expect(reasonsAt(alphaItems, "Projects/alpha/Context.md")).not.toContain("duplicate-name");
		expect(reasonsAt(items, "Library/Papers/PMC7022188.md")).toContain("untitled");
		expect(items.find((item) => item.reason === "frontmatter-syntax")).toMatchObject({
			path: "Library/Methods/bad-yaml.md",
			line: 3,
		});
		expect(items.find((item) => item.reason === "frontmatter-syntax")?.detail).toMatch(/^TAB_AS_INDENT/u);
		expect(reasonsAt(items, "Library/Methods/unclosed.md")).toContain("frontmatter-unclosed");
		expect(reasonsAt(items, "Library/Methods/anchor.md")).toContain("frontmatter-restricted");
		expect(
			items.find((item) => item.path === "Library/Papers/one.md" && item.reason === "same-identity"),
		).toMatchObject({
			detail: "doi:10.1000/xyz",
			related: ["Library/Papers/two.md"],
		});
		expect(
			items.find((item) => item.path === "Library/Methods/copy-a.md" && item.reason === "same-content")
				?.related,
		).toEqual(["Library/Methods/copy-b.md"]);
	});

	it("probes encodings and import traces", async () => {
		const { items } = await health({ project: "alpha" });
		expect(
			items.find((item) => item.path === "Library/Methods/gbk.md" && item.reason === "non-utf8")?.detail,
		).toBe("GB18030");
		expect(reasonsAt(items, "Library/Methods/gbk.md")).not.toContain("untitled");
		expect(reasonsAt(items, "Library/Methods/bom.md")).toContain("bom");
		expect(reasonsAt(items, "Projects/alpha/crlf.md")).toContain("crlf");
		expect(reasonsAt(items, "logseq/bak")).toEqual(["logseq-backup"]);
		expect(reasonsAt(items, "pages/a%2Fb.md")).toEqual(
			expect.arrayContaining(["logseq-namespace", "logseq-properties"]),
		);
		const notion = "Notion/Page 0123456789abcdef0123456789abcdef.md";
		expect(reasonsAt(items, notion)).toEqual(
			expect.arrayContaining(["notion-id-name", "notion-escaped-link", "relative-markdown-link"]),
		);
	});
});

describe("knowledge health paging", () => {
	it("pages findings, filters by category and keeps other projects counted but unlisted", async () => {
		const all = await health({ project: "alpha" });
		const first = await health({ project: "alpha", offset: 0, limit: 5 });
		const second = await health({ project: "alpha", offset: 5, limit: 5 });
		expect(first.items).toEqual(all.items.slice(0, 5));
		expect(second.items).toEqual(all.items.slice(5, 10));
		expect(first.total).toBe(all.total);
		expect(first.listed).toBe(all.listed);

		const encoding = await health({ category: "encoding" });
		expect(encoding.items.every((item) => item.category === "encoding")).toBe(true);
		expect(encoding.counts).toEqual(all.counts);

		const shared = await health({ project: null });
		expect(shared.total).toBe(all.total);
		expect(reasonsAt(shared.items, "Projects/alpha/crlf.md")).toEqual([]);
		expect(shared.listed).toBeLessThan(all.listed);
		expect(reasonsAt(shared.items, "Projects/My Project")).toEqual(["project-folder"]);
		await expect(health({ category: "nope" })).rejects.toThrow("Unknown health category");
	});

	it("pages through every index problem instead of the first 20", async () => {
		for (let index = 0; index < 24; index++)
			await writeFile(join(fixture.vault, "wiki", `n${index}.md`), "# n\n");
		await fixture.request("reconcile", { force: true });
		const status = await fixture.request<{ problems: unknown[] }>("status");
		expect(status.problems).toHaveLength(20);
		const first = await fixture.request<{ total: number; items: { path: string }[] }>("problems", {
			offset: 0,
			limit: 20,
		});
		const rest = await fixture.request<{ total: number; items: { path: string }[] }>("problems", {
			offset: 20,
			limit: 20,
		});
		expect(first.total).toBeGreaterThan(25);
		expect(first.items).toHaveLength(20);
		expect(rest.items).toHaveLength(first.total - 20);
		expect(new Set([...first.items, ...rest.items].map((item) => item.path)).size).toBe(first.total);
	});

	it("readBytes rejects path traversal, symlinks and oversized files", async () => {
		const files = createLocalKnowledgeIndexFiles(fixture.vault);
		await expect(files.readBytes("../outside.md")).rejects.toThrow();
		await expect(files.readBytes("/etc/passwd")).rejects.toThrow();
		await expect(files.readBytes("Library/../Top.md")).rejects.toThrow();
		await expect(files.readBytes("Library/link.md")).rejects.toThrow(/symlink/i);
		await expect(files.readBytes("Library/Papers/big.md")).rejects.toThrow(/1 MiB/i);
	});
});
