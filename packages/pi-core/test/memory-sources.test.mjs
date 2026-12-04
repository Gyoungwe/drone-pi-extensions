import { describe, expect, it } from "vitest";
import piCoreReadOnly from "../src/index.readonly.ts";
import { findMemoriesBySource, readMemory, saveMemoryAsUser } from "../src/lib.ts";
import { parseMemory, serializeMemory } from "../src/memory/entries.ts";
import { makeMemorySaveTool } from "../src/memory/tool.ts";
import { branded, memoryHost } from "./memory-helpers.mjs";

const project = (h) => ({ layer: "project", projectPath: h.project });

describe("B4 bidirectional memory provenance (serialization)", () => {
	it("keeps entries without sources byte-for-byte identical to 1.0", () => {
		const legacy =
			"---\nname: Cite GB/T 7714\ndescription: Citation rule\ntype: feedback\nauthor: bot:main\nclaim: fact\n---\n\nAlways use GB/T 7714.\n";
		const parsed = parseMemory(legacy);
		expect(parsed).toMatchObject({ name: "Cite GB/T 7714", author: "bot:main", claim: "fact" });
		expect(parsed.sources).toBeUndefined();
		expect(serializeMemory(parsed)).toBe(legacy);
		expect(serializeMemory({ ...parsed, sources: [] })).toBe(legacy);
	});

	it("sanitizes, deduplicates, and caps sources at 16 while filtering control chars", () => {
		const sources = [
			{ kind: "doi", ref: "10.1038/s41586-024-00001-1", label: "Nature 2024" },
			{ kind: "doi", ref: "10.1038/s41586-024-00001-1", label: "Duplicate" },
			{ kind: "invalid", ref: "x" },
			{ kind: "url", ref: "https://example.com\nInjected: true" },
			{ kind: "note", ref: "notes/a.md", label: "Bad\nLabel" },
			...Array.from({ length: 20 }, (_, i) => ({ kind: "artifact", ref: `out/fig-${i}.png` })),
		];
		const text = serializeMemory({
			name: "QC threshold",
			description: "QC",
			type: "feedback",
			body: "Use Q30",
			sources,
		});
		const parsed = parseMemory(text);
		expect(parsed.sources).toHaveLength(16);
		expect(parsed.sources[0]).toEqual({
			kind: "doi",
			ref: "10.1038/s41586-024-00001-1",
			label: "Nature 2024",
		});
		expect(parsed.sources.some((s) => s.ref.includes("\n"))).toBe(false);
	});
});

describe("B4 bidirectional memory provenance (reverse lookup & access)", () => {
	it("saves sources via memory_save and supports cross-entry reverse lookup via tool and library", async () => {
		const h = await memoryHost();
		h.pi.registerTool(makeMemorySaveTool(h.pi));
		const doi = "10.1093/molbev/msz123";
		const first = await h.call("memory_save", {
			type: "feedback",
			name: "Gene tree filter",
			body: "Drop sequences shorter than 300aa",
			sources: [
				{ kind: "doi", ref: doi, label: "MBE 2019" },
				{ kind: "handoff", ref: "ho_001" },
			],
		});
		const second = saveMemoryAsUser(project(h), {
			type: "user",
			name: "Outgroup choice",
			body: "Use basal outgroup",
			sources: [{ kind: "doi", ref: doi }],
		});
		saveMemoryAsUser(project(h), {
			type: "user",
			name: "Unrelated",
			body: "No sources",
		});

		expect(readMemory(project(h), first.details.file).entry.sources).toEqual([
			{ kind: "doi", ref: doi, label: "MBE 2019" },
			{ kind: "handoff", ref: "ho_001" },
		]);

		const libLookup = findMemoriesBySource(project(h), { kind: "doi", ref: doi });
		expect(libLookup.v).toBe(1);
		expect(libLookup.layer).toBe("project");
		expect(libLookup.matches.map((m) => m.file).sort()).toEqual([first.details.file, second.file].sort());

		const toolLookup = await h.call("memory_save", {
			action: "by_source",
			sourceRef: "ho_001",
			sourceKind: "handoff",
		});
		expect(toolLookup.details).toMatchObject({
			v: 1,
			action: "by_source",
			layer: "project",
			sourceRef: "ho_001",
			sourceKind: "handoff",
		});
		expect(toolLookup.details.matches.map((m) => m.file)).toEqual([first.details.file]);
	});

	it("allows by_source without identity in read-only entry and enforces access=off", async () => {
		const h = await memoryHost();
		piCoreReadOnly(h.pi);
		await h.start();
		saveMemoryAsUser(project(h), {
			type: "feedback",
			name: "Pipeline note",
			body: "Keep raw BAM",
			sources: [{ kind: "zotero", ref: "ZKEY99" }],
		});

		const noId = await h.call("memory_save", { action: "by_source", sourceRef: "ZKEY99" });
		expect(noId.details.matches).toHaveLength(1);

		h.answer(branded("bot:locked", { access: { project: "off" } }));
		await expect(h.call("memory_save", { action: "by_source", sourceRef: "ZKEY99" })).rejects.toThrow(
			"turned off",
		);
	});
});
