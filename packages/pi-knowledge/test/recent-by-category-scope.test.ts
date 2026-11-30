import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createKnowledgeIndexRuntime } from "../src/core/index-runtime.js";
import { createLocalKnowledgeIndexFiles } from "../src/core/index-runtime-local.js";
import type { KnowledgeIndexTransport } from "../src/core/index-runtime-ports.js";

type Groups = Record<string, { path: string }[]>;
type Response = { groups: Groups; counts: Record<string, number> };

const shared = "Library/Methods/assay.md",
	alpha = "Projects/alpha/Methods/alpha.md",
	beta = "Projects/beta/Software/beta.md";

async function openIndex(root: string) {
	const vault = join(root, "Vault");
	for (const [path, body] of [
		[shared, "# Assay method\n"],
		[alpha, "# Alpha method\n"],
		[beta, "---\ntype: software\n---\n# Beta tools\n"],
	]) {
		await mkdir(join(vault, path, ".."), { recursive: true });
		await writeFile(join(vault, path), body);
	}
	const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	let receive: Parameters<KnowledgeIndexTransport["onMessage"]>[0] | null = null;
	let next = 0;
	const runtime = await createKnowledgeIndexRuntime(
		{ database: join(root, "index.sqlite"), backgroundReconcile: false },
		{ ...createLocalKnowledgeIndexFiles(vault), watch: null },
		{
			onMessage: (handler) => {
				receive = handler;
			},
			close: () => undefined,
			send(message: { id?: number; ready?: boolean; uiChanged?: boolean; error?: string; result?: unknown }) {
				if (message.ready || message.uiChanged || message.id === undefined) return;
				const request = pending.get(message.id);
				pending.delete(message.id);
				if (message.error) request?.reject(new Error(message.error));
				else request?.resolve(message.result);
			},
		},
	);
	const request = async (op: string, args: Record<string, unknown>) => {
		const handler = receive;
		if (!handler) throw new Error("index runtime did not subscribe");
		const id = ++next;
		const response = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
		await handler({ id, op, args });
		return response;
	};
	await request("reconcile", { force: true });
	return { runtime, request };
}

const paths = (groups: Groups) =>
	Object.values(groups)
		.flat()
		.map((note) => note.path)
		.sort();

it("scopes recentByCategory groups exactly like its counts for every project value", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "recent-by-category-scope-")));
	const { runtime, request } = await openIndex(root);
	try {
		const cases: [Record<string, unknown>, string[]][] = [
			[{}, [shared, alpha, beta]],
			[{ project: null }, [shared]],
			[{ project: "" }, [shared]],
			[{ project: "alpha" }, [shared, alpha]],
		];
		for (const [scope, expected] of cases) {
			const response = (await request("recentByCategory", { ...scope, limit: 50 })) as Response;
			expect(paths(response.groups), JSON.stringify(scope)).toEqual([...expected].sort());
			for (const [category, notes] of Object.entries(response.groups))
				expect(notes.length, `${JSON.stringify(scope)} ${category}`).toBe(response.counts[category]);
		}
	} finally {
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}
});
