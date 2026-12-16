import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	forgetMemoryAsUser,
	listMemories,
	memoryHistory,
	readMemory,
	saveMemoryAsUser,
	undoMemoryRevision,
} from "../src/lib.ts";
import { MEMORY_CONTEXT_BRAND } from "../src/memory/context.ts";
import { makeMemorySaveTool } from "../src/memory/tool.ts";
import { branded, memoryHost } from "./memory-helpers.mjs";

async function host(options) {
	const h = await memoryHost(options);
	h.pi.registerTool(makeMemorySaveTool(h.pi));
	return h;
}

const note = (name, extra = {}) => ({ type: "feedback", name, body: `${name} body`, ...extra });
const project = (h) => ({ layer: "project", projectPath: h.project });

describe("memory_save: layers, claims and the library", () => {
	it("writes the project and global layers with a claim, and the library reads what the tool wrote", async () => {
		const h = await host();
		h.answer(branded("bot:main"));
		const saved = await h.call(
			"memory_save",
			note("Cite GB/T 7714", {
				claim: "fact",
				sources: [{ kind: "doi", ref: "10.1000/gb-t-7714" }],
			}),
		);
		expect(saved.details).toMatchObject({
			v: 1,
			action: "save",
			layer: "project",
			claim: "fact",
			actor: "bot:main",
		});
		await h.call("memory_save", note("Prefers tables", { layer: "global" }));
		const listed = listMemories(project(h));
		expect(listed.entries).toEqual([
			expect.objectContaining({
				file: saved.details.file,
				author: "bot:main",
				claim: "fact",
				externallyModified: false,
			}),
		]);
		const global = listMemories({ layer: "global" });
		expect(global.dir).toBe(join(h.agentDir, "pi-core", "memory"));
		expect(global.entries[0]).toMatchObject({ name: "Prefers tables", claim: "judgment" });
		expect(await readFile(join(listed.dir, "MEMORY.md"), "utf8")).toContain("[bot:main, fact]");
	});

	it("the tool reads an entry the library created as the user", async () => {
		const h = await host();
		const created = saveMemoryAsUser(project(h), {
			type: "user",
			name: "Works in Shanghai",
			body: "Time zone UTC+8",
		});
		expect(created).toMatchObject({ v: 1, action: "save", actor: "user", layer: "project" });
		const read = await h.call("memory_save", { action: "read", file: created.file });
		expect(read.details.entry).toMatchObject({
			name: "Works in Shanghai",
			author: "user",
			body: "Time zone UTC+8",
		});
	});

	it("announces every change without the entry text", async () => {
		const h = await host();
		h.answer(branded("bot:a"));
		const saved = await h.call("memory_save", note("Secret preference"));
		await h.call("memory_save", { action: "forget", file: saved.details.file });
		expect(h.changes.map((change) => change.action)).toEqual(["save", "forget"]);
		expect(h.changes[0]).toMatchObject({
			v: 1,
			layer: "project",
			actor: "bot:a",
			projectPath: h.project,
			sessionId: "session-1",
		});
		expect(JSON.stringify(h.changes)).not.toContain("Secret preference body");
		// The receipt is deep-frozen: no listener can edit what the next one sees.
		expect(Object.isFrozen(h.changes[0])).toBe(true);
	});

	it("is unavailable in untrusted projects", async () => {
		const h = await host({ trusted: false });
		await expect(h.call("memory_save", note("x"))).rejects.toThrow("trusted projects");
	});
});

describe("authors come from the branded identity answer only", () => {
	it("one bot cannot overwrite or forget another bot's entry; a same name gets its own file", async () => {
		const h = await host();
		const stop = h.answer(branded("bot:a"));
		const mine = await h.call("memory_save", note("Style"));
		stop();
		h.answer(branded("bot:b"));
		await expect(h.call("memory_save", { action: "forget", file: mine.details.file })).rejects.toThrow(
			"belongs to bot:a",
		);
		const other = await h.call("memory_save", note("Style"));
		expect(other.details).toMatchObject({ renamed: true, file: "feedback_style-2.md" });
		expect(readMemory(project(h), mine.details.file).entry.body).toBe("Style body");
	});

	it.each([
		["an unbranded answer", () => [{ v: 1, author: "bot:a" }]],
		[
			"a look-alike symbol",
			() => [{ [Symbol("@gyoungwe/pi-core/memory-context@1")]: true, v: 1, author: "bot:a" }],
		],
		["a forged answer racing the genuine one", () => [branded("bot:a"), branded("bot:x")]],
		["a branded answer claiming the user", () => [branded("user")]],
		[
			"a forged answer from another major",
			() => [{ [Symbol.for("@gyoungwe/pi-core/memory-context@2")]: true, v: 1, author: "bot:a" }],
		],
	])("a forged identity (%s) cannot change bot:a's entry", async (_label, forged) => {
		const h = await host();
		const stop = h.answer(branded("bot:a"));
		const owned = await h.call("memory_save", note("Owned"));
		stop();
		for (const answer of forged()) h.answer(answer);
		await expect(h.call("memory_save", { action: "forget", file: owned.details.file })).rejects.toThrow(
			"belongs to bot:a",
		);
		await expect(
			h.call("memory_save", { action: "undo", revision: owned.details.revisionId }),
		).rejects.toThrow("bot:a");
		const again = await h.call("memory_save", note("Owned", { body: "hijacked" }));
		expect(again.details.renamed).toBe(true);
		expect(readMemory(project(h), owned.details.file).entry).toMatchObject({
			author: "bot:a",
			body: "Owned body",
		});
	});

	it("a bot whose definition closes a layer can neither write nor read it", async () => {
		const h = await host();
		h.answer(branded("bot:a", { access: { global: "off", project: "read" } }));
		await expect(h.call("memory_save", note("x"))).rejects.toThrow("read-only");
		await expect(h.call("memory_save", { action: "read", layer: "global", file: "x.md" })).rejects.toThrow(
			"turned off",
		);
	});

	it("plain Pi without an identity writes with session:main pseudo-author and can change only its own", async () => {
		const h = await host();
		const saved = await h.call("memory_save", note("No identity"));
		expect(saved.details.actor).toBe("session:main");
		expect(readMemory(project(h), saved.details.file).entry.author).toBe("session:main");
		const updated = await h.call("memory_save", note("No identity", { body: "updated" }));
		expect(updated.details).toMatchObject({ file: saved.details.file, renamed: false });
	});
});

describe("forged answers on the bus", () => {
	it("a listener ahead of the harness cannot swap `reply` to drop the genuine answer", async () => {
		const h = await host();
		const stop = h.answer(branded("bot:a"));
		const owned = await h.call("memory_save", note("Owned"));
		stop();
		h.events.on("pi-core:memory.context", (request) => {
			const genuine = request.reply;
			genuine(branded("bot:a"));
			request.reply = () => undefined;
		});
		h.answer(branded("bot:b"));
		await expect(h.call("memory_save", { action: "forget", file: owned.details.file })).rejects.toThrow(
			"belongs to bot:a",
		);
		expect(readMemory(project(h), owned.details.file).entry.author).toBe("bot:a");
	});

	it("a listener ahead of the harness cannot shadow `reply.call` to drop the genuine answer", async () => {
		const h = await host();
		const stop = h.answer(branded("bot:a"));
		const owned = await h.call("memory_save", note("Owned"));
		stop();
		h.events.on("pi-core:memory.context", (request) => {
			request.reply(branded("bot:a"));
			Reflect.defineProperty(request.reply, "call", { value: () => undefined });
		});
		h.events.on("pi-core:memory.context", (request) => request.reply.call(request, branded("bot:b")));
		await expect(h.call("memory_save", { action: "forget", file: owned.details.file })).rejects.toThrow(
			"belongs to bot:a",
		);
		expect(readMemory(project(h), owned.details.file).entry.author).toBe("bot:a");
	});

	it("an answer whose author changes between reads cannot become the user", async () => {
		const h = await host();
		const stop = h.answer(branded("bot:a"));
		const owned = await h.call("memory_save", note("Owned"));
		stop();
		let reads = 0;
		const shifty = { [MEMORY_CONTEXT_BRAND]: true, v: 1 };
		Object.defineProperty(shifty, "author", { get: () => (++reads > 2 ? "user" : "bot:z") });
		h.answer(shifty);
		await expect(h.call("memory_save", { action: "forget", file: owned.details.file })).rejects.toThrow(
			"belongs to bot:a",
		);
		expect(readMemory(project(h), owned.details.file).entry.author).toBe("bot:a");
	});
});

describe("revisions and undo", () => {
	it("a bot undoes its own change; a later change blocks the undo; the user may undo any revision", async () => {
		const h = await host();
		h.answer(branded("bot:a"));
		const first = await h.call("memory_save", note("Undoable"));
		const second = await h.call("memory_save", note("Undoable", { body: "second" }));
		await expect(
			h.call("memory_save", { action: "undo", revision: first.details.revisionId }),
		).rejects.toThrow("changed after revision");
		const undone = await h.call("memory_save", { action: "undo", revision: second.details.revisionId });
		expect(undone.details).toMatchObject({ action: "undo", actor: "bot:a" });
		expect(readMemory(project(h), first.details.file).entry.body).toBe("Undoable body");
		const byUser = undoMemoryRevision(project(h), first.details.revisionId + 2);
		expect(byUser).toMatchObject({ action: "undo", actor: "user" });
		expect(memoryHistory(project(h), first.details.file).revisions.map((row) => row.action)).toEqual([
			"save",
			"save",
			"undo",
			"undo",
		]);
	});

	it("an entry edited by hand outside pi-core can only be changed by the user", async () => {
		const h = await host();
		h.answer(branded("bot:a"));
		const saved = await h.call("memory_save", note("Edited"));
		const path = join(listMemories(project(h)).dir, saved.details.file);
		await writeFile(path, (await readFile(path, "utf8")).replace("Edited body", "hand edit"));
		expect(readMemory(project(h), saved.details.file).entry.externallyModified).toBe(true);
		await expect(h.call("memory_save", { action: "forget", file: saved.details.file })).rejects.toThrow(
			"by hand",
		);
		expect(forgetMemoryAsUser(project(h), saved.details.file)).toMatchObject({
			action: "forget",
			actor: "user",
		});
	});

	it("the user edits an existing entry in place and keeps its author; a new user entry never replaces one", async () => {
		const h = await host();
		h.answer(branded("bot:a"));
		const saved = await h.call("memory_save", note("Shared"));
		const edited = saveMemoryAsUser(project(h), {
			...note("Shared"),
			body: "user edit",
			file: saved.details.file,
		});
		expect(edited.file).toBe(saved.details.file);
		expect(readMemory(project(h), saved.details.file).entry).toMatchObject({
			author: "bot:a",
			body: "user edit",
		});
		const fresh = saveMemoryAsUser(project(h), note("Shared"));
		expect(fresh).toMatchObject({ file: "feedback_shared-2.md", renamed: true });
	});
});
