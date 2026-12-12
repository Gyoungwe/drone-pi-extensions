import { expect, it, vi } from "vitest";
import { literatureSearch } from "../src/web/literature-search.js";
import { metadataFetch, publicQuery } from "../src/web/public-index.js";

it("allows only public terms and two fixed metadata indexes", async () => {
	for (const query of [
		"/Users/user/a",
		"file:///tmp/a",
		"user@example.org",
		"https://example.org",
		"C:\\private\\a",
		"~/data",
		"alice/token",
	])
		expect(() => publicQuery(query)).toThrow();
	expect(publicQuery("10.1000/example")).toBe("10.1000/example");
	await expect(metadataFetch("https://example.org/works")).rejects.toThrow();
});
it("uses the DOI from the actual work, not the input or title", async () => {
	const result = await literatureSearch({ query: "10.1000/sample", source: "crossref" }, undefined, {
		now: () => new Date(),
		assertUrl: async (raw) => new URL(raw),
		fetch: async (url) => {
			expect(String(url)).toContain("/works/10.1000%2Fsample");
			return Response.json({ message: { title: ["10.1000/other"], DOI: "10.1000/actual" } });
		},
	});
	expect(result.details.hits).toMatchObject([{ doi: "10.1000/actual" }]);
});
it("paces concurrent PubMed calls and aborts stalled requests", async () => {
	vi.useFakeTimers();
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const abort = new AbortController();
		setTimeout(() => abort.abort(), ms);
		return abort.signal;
	});
	const starts: number[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: unknown, init: RequestInit) => {
			starts.push(Date.now());
			if (starts.length === 4)
				return new Promise<Response>((_, reject) =>
					init.signal?.addEventListener("abort", () => reject(Error("timeout"))),
				);
			return Response.json({});
		}),
	);
	try {
		const requests = Promise.all(
			Array.from({ length: 4 }, () =>
				metadataFetch("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi"),
			),
		);
		const check = expect(requests).rejects.toThrow(/timeout/);
		await vi.advanceTimersByTimeAsync(999);
		expect(starts).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(15000);
		await check;
	} finally {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	}
});
