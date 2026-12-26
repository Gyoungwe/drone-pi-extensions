import { describe, expect, it } from "vitest";
import {
	computeOverlapHint,
	lookupHostLiteratureText,
	normalizeForQuoteMatch,
	normalizeRefId,
	SessionLiteratureCache,
	verifyCitationSnippet,
	verifySnippetAgainstSources,
} from "../src/citation-grounding.js";
import { LITERATURE_LOOKUP_TEXT_TOPIC } from "../src/research-ledger-schema.js";

describe("normalizeRefId & normalizeForQuoteMatch", () => {
	it("normalizes DOI, PMID, PMCID, vault, and URL identifiers", () => {
		expect(normalizeRefId("https://doi.org/10.1038/S41586-024-00001-X")).toBe(
			"doi:10.1038/s41586-024-00001-x",
		);
		expect(normalizeRefId("DOI: 10.1101/2025.01.01.123456")).toBe("doi:10.1101/2025.01.01.123456");
		expect(normalizeRefId("10.1016/j.cell.2024.01.001")).toBe("doi:10.1016/j.cell.2024.01.001");
		expect(normalizeRefId("PMID: 39123456")).toBe("pmid:39123456");
		expect(normalizeRefId("pmc9876543")).toBe("pmcid:PMC9876543");
		expect(normalizeRefId("vault: doc-42")).toBe("vault:doc-42");
		expect(normalizeRefId("https://example.org/paper.pdf")).toBe("url:https://example.org/paper.pdf");
	});

	it("normalizes PDF line-break hyphenation, soft hyphens, zero-width chars, and smart quotes", () => {
		const raw = "“Dif\u00ADferen-\n  tial expres-\r\nsion” of\u200B gene\u2014X was\u2019 observed.";
		expect(normalizeForQuoteMatch(raw)).toBe('"differential expression" of gene-x was\' observed.');
	});

	it("avoids O(N^2) ReDoS on pathological newline sequences (< 50ms)", () => {
		const evil = `a-${"\n".repeat(30000)}!`;
		const start = performance.now();
		const out = normalizeForQuoteMatch(evil);
		const elapsedMs = performance.now() - start;
		expect(out).toBe("a- !");
		expect(elapsedMs).toBeLessThan(50);
	});
});

describe("verifySnippetAgainstSources (three-stage deterministic grounding)", () => {
	it("rejects empty, single-char, punctuation-only, and sub-threshold snippets as mismatch", () => {
		const sources = [
			{
				source: "session_cache" as const,
				text: "In cohort A, a... short text and 基因上调 with median survival improved by 4.2 months.",
			},
		];
		for (const bad of ["", "   ", "a", "...", "short text", "基因上调"]) {
			expect(verifySnippetAgainstSources(bad, sources)).toEqual({
				validationStatus: "mismatch",
				overlapHint: 0,
			});
		}
		expect(
			verifySnippetAgainstSources("基因表达显著上调", [
				{ source: "session_cache", text: "本研究发现处理组中基因表达显著上调。" },
			]),
		).toEqual({ validationStatus: "verified", matchedSource: "session_cache" });
	});

	it("Stage 1: exact substring match returns verified with source and 1-based page", () => {
		const res = verifySnippetAgainstSources("median survival improved by 4.2 months", [
			{
				source: "literature_vault_pdf",
				pages: ["Title page", "In cohort A, median survival improved by 4.2 months (p = 0.01)."],
			},
		]);
		expect(res).toEqual({
			validationStatus: "verified",
			matchedSource: "literature_vault_pdf",
			matchedPage: 2,
		});
	});

	it("Stage 2: PDF hyphenated line break + curly quotes returns verified_normalized", () => {
		const pdfPage =
			"We found that “transcrip-\n tional reprog-\r\nramming” occurred in 82% of treated\u00AD donors.";
		const res = verifySnippetAgainstSources(
			'"transcriptional reprogramming" occurred in 82% of treated donors',
			[{ source: "literature_vault_pdf", pages: ["Intro", "Methods", pdfPage] }],
		);
		expect(res).toEqual({
			validationStatus: "verified_normalized",
			matchedSource: "literature_vault_pdf",
			matchedPage: 3,
		});
	});

	it("Stage 3: altering even one word produces mismatch and never auto-passes despite high overlapHint", () => {
		const sourceText =
			"Single-cell profiling across twelve independent patient donors revealed a robust reduction in interferon gamma signaling after treatment.";
		const tamperedSnippet =
			"Single-cell profiling across twelve independent patient donors revealed a robust increase in interferon gamma signaling after treatment.";
		const res = verifySnippetAgainstSources(tamperedSnippet, [{ source: "session_cache", text: sourceText }]);
		expect(res.validationStatus).toBe("mismatch");
		expect(res.overlapHint).toBeGreaterThan(0.9);
		expect(res.matchedSource).toBeUndefined();
		expect(
			computeOverlapHint(normalizeForQuoteMatch(sourceText), normalizeForQuoteMatch(tamperedSnippet)),
		).toBeGreaterThan(0.9);
	});

	it("returns unchecked when no local sources exist for a valid-length snippet", () => {
		expect(verifySnippetAgainstSources("Uncached scientific claim with sufficient length", [])).toEqual({
			validationStatus: "unchecked",
		});
	});
});

describe("SessionLiteratureCache & host Literature Vault bridge", () => {
	it("ingests literature tool results and enforces 64-entry LRU bound", () => {
		const cache = new SessionLiteratureCache();
		cache.ingestToolResult("literature_search", {
			results: [
				{ doi: "10.1000/first", abstract: "First paper abstract text." },
				{ pmid: "12345", text: "Second paper body text." },
			],
		});
		expect(cache.get("doi:10.1000/first")?.text).toContain("First paper abstract");
		expect(cache.get("pmid:12345")?.text).toContain("Second paper body");

		for (let i = 0; i < 70; i += 1) {
			cache.set(`doi:10.1000/p${i}`, `Paper ${i} body`);
		}
		expect(cache.size).toBe(64);
		expect(cache.get("doi:10.1000/first")).toBeNull();
		expect(cache.get("doi:10.1000/p69")?.text).toBe("Paper 69 body");
	});

	it("queries drone:literature/lookup-text/v1 bridge, returns matchedPage, and degrades safely on missing/throwing host", async () => {
		const cache = new SessionLiteratureCache();
		const degraded = await verifyCitationSnippet({
			refId: "doi:10.1000/unknown",
			snippet: "Not cached anywhere in local sources",
			sessionCache: cache,
			events: { emit: () => undefined },
			now: "2026-12-26T00:00:00.000Z",
		});
		expect(degraded.validationStatus).toBe("unchecked");
		expect(await lookupHostLiteratureText(undefined, "doi:10.1000/unknown")).toBeNull();
		expect(
			await lookupHostLiteratureText(
				{
					emit: () => {
						throw new Error("host listener boom");
					},
				},
				"doi:10.1000/unknown",
			),
		).toBeNull();

		const bridgeEvents = {
			emit(topic: string, payload: unknown) {
				if (topic !== LITERATURE_LOOKUP_TEXT_TOPIC) return;
				const req = payload as { v: number; refId: string; reply: (val: unknown) => void };
				if (req.v === 1 && req.refId === "doi:10.1038/demo") {
					req.reply({
						abstractText: "Abstract summary.",
						pages: ["Page one", "Exact PDF quote on page two.", "Page three"],
					});
				}
			},
		};
		const hit = await verifyCitationSnippet({
			refId: "https://doi.org/10.1038/DEMO",
			snippet: "Exact PDF quote on page two.",
			sessionCache: cache,
			events: bridgeEvents,
			now: "2026-12-26T00:00:00.000Z",
		});
		expect(hit).toMatchObject({
			refId: "doi:10.1038/demo",
			validationStatus: "verified",
			matchedSource: "literature_vault_pdf",
			matchedPage: 2,
		});
	});
});
