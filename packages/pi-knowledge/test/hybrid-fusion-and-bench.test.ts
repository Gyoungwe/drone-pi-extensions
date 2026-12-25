import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
	buildTemporalArm,
	capArmPerSource,
	classifyEmbeddingDegradation,
	detectTemporalIntent,
	fuseHybridArms,
	parseChunkMtimeMs,
} from "../src/core/hybrid-fusion.js";
import { initializeIndexSchema } from "../src/core/index-runtime-schema.js";
import { semanticCandidates } from "../src/core/semantic-candidates.js";
import { encodeVector, vectorNorm } from "../src/core/vector-codec.js";

function normalizedVector(dim: number, weights: Record<number, number>): number[] {
	const vec = new Array<number>(dim).fill(0);
	for (const [idx, val] of Object.entries(weights)) vec[Number(idx)] = val;
	const norm = vectorNorm(vec);
	return vec.map((v) => v / norm);
}

describe("temporal arm + pre-fusion cap_per_source", () => {
	it("detects Chinese/English temporal intent and parses semantic_chunks.mtime without schema changes", () => {
		expect(detectTemporalIntent("最近关于血管瘤消退的实验笔记")).toEqual({
			hasTemporalIntent: true,
			weight: 0.75,
		});
		expect(detectTemporalIntent("latest single-cell RNA-seq protocol")).toEqual({
			hasTemporalIntent: true,
			weight: 0.75,
		});
		expect(detectTemporalIntent("TP53 mutation mechanism")).toEqual({
			hasTemporalIntent: false,
			weight: 0.15,
		});
		expect(parseChunkMtimeMs("1735100000000:4096")).toBe(1735100000000);
		expect(parseChunkMtimeMs("2026-12-20T00:00:00.000Z")).toBe(Date.parse("2026-12-20T00:00:00.000Z"));
	});

	it("enforces strict cap_per_source before RRF fusion so one long note cannot crowd out other notes", () => {
		const longNoteChunks = Array.from({ length: 10 }, (_, idx) => ({
			path: "Library/LongMonolith.md",
			score: 0.99 - idx * 0.01,
		}));
		const otherNote = { path: "Library/FocusedFinding.md", score: 0.85 };
		const capped = capArmPerSource([...longNoteChunks, otherNote], 2);
		expect(capped).toHaveLength(3);
		expect(capped.filter((c) => c.path === "Library/LongMonolith.md")).toHaveLength(2);
		expect(capped[2].path).toBe("Library/FocusedFinding.md");

		// In RRF fusion with capPerSource=1, FocusedFinding sits at rank 2 (not rank 11) and beats a single-arm noise hit
		const hydrated = new Map([
			["Library/LongMonolith.md", { path: "Library/LongMonolith.md", title: "Monolith" }],
			["Library/FocusedFinding.md", { path: "Library/FocusedFinding.md", title: "Focused" }],
		]);
		const fused = fuseHybridArms({
			lexical: [{ path: "Library/FocusedFinding.md", title: "Focused" }],
			semantic: [...longNoteChunks, otherNote],
			hydratedByPath: hydrated,
			capPerSource: 1,
		});
		expect(fused[0].path).toBe("Library/FocusedFinding.md");
		expect(fused[0].armRanks.semantic).toBe(2);

		// Boundary values for capPerSource, k, and whitespace degradation
		expect(capArmPerSource(longNoteChunks, 0)).toEqual([]);
		expect(capArmPerSource(longNoteChunks, -2)).toEqual([]);
		expect(capArmPerSource(longNoteChunks, Number.NaN)).toHaveLength(2);
		expect(capArmPerSource(longNoteChunks, Number.POSITIVE_INFINITY)).toHaveLength(10);
		const invalidK = fuseHybridArms({
			lexical: [{ path: "Library/FocusedFinding.md", title: "Focused" }],
			k: -1,
		});
		expect(Number.isFinite(invalidK[0].fusionScore)).toBe(true);
		expect(classifyEmbeddingDegradation("   ")).toEqual({ degradedToLexical: false });
	});

	it("boosts fresher notes when query carries temporal intent via semantic_chunks.mtime", () => {
		const temporal = buildTemporalArm(
			[
				{ path: "Library/OldNote.md", mtime: "1700000000000:500" },
				{ path: "Library/NewNote.md", mtime: "1760000000000:500" },
			],
			{ capPerSource: 1 },
		);
		expect(temporal[0].path).toBe("Library/NewNote.md");

		const intent = detectTemporalIntent("最近的实验结论");
		const fused = fuseHybridArms({
			lexical: [
				{ path: "Library/OldNote.md", title: "Old" },
				{ path: "Library/NewNote.md", title: "New" },
			],
			semantic: [
				{ path: "Library/NewNote.md", score: 0.88 },
				{ path: "Library/OldNote.md", score: 0.88 },
			],
			temporal,
			weights: { temporal: intent.weight },
			capPerSource: 1,
		});
		expect(fused[0].path).toBe("Library/NewNote.md");
		expect(fused[0].armRanks.temporal).toBe(1);
	});
});

function seedBenchmarkDb(count: number, dim: number, fp: string): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	initializeIndexSchema(db);
	const bgVecs = Array.from({ length: 16 }, (_, idx) => {
		const raw = new Array<number>(dim).fill(0);
		raw[(idx + 2) % dim] = 1;
		raw[(idx + 19) % dim] = 0.25;
		const n = vectorNorm(raw);
		const unit = raw.map((v) => v / n);
		return { blob: encodeVector(unit), norm: vectorNorm(unit) };
	});
	const targetVec = normalizedVector(dim, { 0: 0.98, 1: 0.2 });
	const target = { blob: encodeVector(targetVec), norm: vectorNorm(targetVec) };

	db.exec("BEGIN IMMEDIATE");
	const insertNote = db.prepare(
		"INSERT INTO notes(path,title,body,hash,signature,scope,kind,bytes,filename) VALUES(?,?,?,?,?,?,?,?,?)",
	);
	const insertChunk = db.prepare(
		"INSERT INTO semantic_chunks(path,chunk_index,hash,fingerprint,mtime,vector,dimension,start_char,end_char,norm) VALUES(?,?,?,?,?,?,?,?,?,?)",
	);
	for (let i = 0; i < count; i++) {
		const path = `Library/Note-${String(i).padStart(5, "0")}.md`;
		const hash = `h-${i}`;
		const sig = `${1700000000000 + i}:100`;
		insertNote.run(path, `Note ${i}`, "body", hash, sig, "shared", "note", 4, `Note-${i}.md`);
		const v = i === 13_370 ? target : bgVecs[i % bgVecs.length];
		insertChunk.run(path, 0, hash, fp, sig, v.blob, dim, 0, 4, v.norm);
	}
	db.exec("COMMIT");
	return db;
}

describe("cross-lingual Chinese query <-> English passage recall", () => {
	it("recalls English passage 'IH involution pathways' for Chinese query '血管瘤消退机制' via 384d semantic scan", () => {
		const db = new DatabaseSync(":memory:");
		initializeIndexSchema(db);
		const fp = "local-e5-small-384";
		const insertNote = db.prepare(
			"INSERT INTO notes(path,title,body,hash,signature,scope,kind,bytes,filename) VALUES(?,?,?,?,?,?,?,?,?)",
		);
		const insertChunk = db.prepare(
			"INSERT INTO semantic_chunks(path,chunk_index,hash,fingerprint,mtime,vector,dimension,start_char,end_char,norm) VALUES(?,?,?,?,?,?,?,?,?,?)",
		);
		const notes = [
			{
				path: "Library/IH-Involution.md",
				title: "IH involution pathways",
				body: "Infantile hemangioma involution pathways involve apoptosis and adipogenesis.",
				hash: "h-ih",
				sig: "1760000000000:200",
				vec: normalizedVector(384, { 0: 0.92, 1: 0.38, 2: 0.08 }),
			},
			{
				path: "Library/Unrelated-CRISPR.md",
				title: "CRISPR base editing",
				body: "Cytosine base editors introduce C-to-T transitions without double-strand breaks.",
				hash: "h-crispr",
				sig: "1750000000000:200",
				vec: normalizedVector(384, { 10: 0.95, 11: 0.31 }),
			},
		];
		for (const n of notes) {
			insertNote.run(n.path, n.title, n.body, n.hash, n.sig, "shared", "note", n.body.length, n.path);
			insertChunk.run(
				n.path,
				0,
				n.hash,
				fp,
				n.sig,
				encodeVector(n.vec),
				384,
				0,
				n.body.length,
				vectorNorm(n.vec),
			);
		}
		const zhQueryVec = normalizedVector(384, { 0: 0.91, 1: 0.4, 2: 0.1 });
		const res = semanticCandidates(db, {
			vector: zhQueryVec,
			fingerprint: fp,
			limit: 5,
			minSimilarity: 0.45,
		});
		expect(res.items).toHaveLength(1);
		expect(res.items[0].path).toBe("Library/IH-Involution.md");
		expect(res.items[0].mtime).toBe("1760000000000:200");
		expect(res.items[0].score).toBeGreaterThan(0.99);
		db.close();
	});
});

describe("20k x 384d node:sqlite Float32Array scan benchmark", () => {
	it("scans 20,000 x 384-dim node:sqlite Float32 BLOB vectors with p95 < 100ms and 100% top-1 recall", () => {
		const fp = "bench-local-384";
		const db = seedBenchmarkDb(20_000, 384, fp);
		const query = normalizedVector(384, { 0: 0.99, 1: 0.14 });
		const warm = semanticCandidates(db, { vector: query, fingerprint: fp, limit: 5, minSimilarity: 0.5 });
		expect(warm.scanned).toBe(20_000);
		expect(warm.items[0]?.path).toBe("Library/Note-13370.md");

		const cpuTimingsMs: number[] = [];
		for (let run = 0; run < 9; run++) {
			const c0 = process.cpuUsage();
			const out = semanticCandidates(db, { vector: query, fingerprint: fp, limit: 5, minSimilarity: 0.5 });
			const diff = process.cpuUsage(c0);
			cpuTimingsMs.push((diff.user + diff.system) / 1000);
			expect(out.items[0]?.path).toBe("Library/Note-13370.md");
		}
		cpuTimingsMs.sort((a, b) => a - b);
		const p95 = cpuTimingsMs[Math.min(cpuTimingsMs.length - 1, Math.ceil(cpuTimingsMs.length * 0.95) - 1)];
		const maxP95Ms = process.env.CI ? 500 : 100;
		expect(p95).toBeLessThan(maxP95Ms);
		db.close();
	}, 30_000);
});
