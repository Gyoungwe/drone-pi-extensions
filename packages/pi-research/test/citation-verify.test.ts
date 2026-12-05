import { expect, it } from "vitest";
import { citationVerify } from "../src/web/citation-verify.js";

const allowHttps = async (rawUrl: string) => new URL(rawUrl);

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

const RETRACTED_CROSSREF = {
	message: {
		DOI: "10.1016/S0140-6736(20)31180-6",
		title: ["Hydroxychloroquine or chloroquine with or without a macrolide for treatment of COVID-19"],
		author: [{ family: "Mehra", given: "Mandeep R" }],
		issued: { "date-parts": [[2020, 5, 22]] },
		volume: "395",
		issue: "10240",
		page: "1820",
		"updated-by": [
			{
				DOI: "10.1016/s0140-6736(20)31324-6",
				type: "retraction",
				label: "Retraction",
				source: "retraction-watch",
				updated: { "date-parts": [[2020, 6, 5]] },
			},
		],
	},
};

const RETRACTED_OPENALEX = {
	id: "https://openalex.org/W3027000000",
	doi: "https://doi.org/10.1016/s0140-6736(20)31180-6",
	title: "Hydroxychloroquine or chloroquine with or without a macrolide for treatment of COVID-19",
	publication_year: 2020,
	is_retracted: true,
	authorships: [{ author: { display_name: "Mandeep R. Mehra" } }],
	biblio: { volume: "395", issue: "10240", first_page: "1820" },
};

const RETRACTED_EPMC = {
	resultList: {
		result: [
			{
				pmid: "32450107",
				doi: "10.1016/S0140-6736(20)31180-6",
				pubYear: "2020",
				pubTypeList: { pubType: ["Journal Article", "Retracted Publication"] },
				commentCorrectionList: {
					commentCorrection: [{ type: "Retraction in", id: "32511943", reference: "Lancet 2020" }],
				},
			},
		],
	},
};

const ALPHAFOLD_CROSSREF = {
	message: {
		DOI: "10.1038/s41586-021-03819-2",
		title: ["Highly accurate protein structure prediction with AlphaFold"],
		author: [{ family: "Jumper", given: "John" }],
		issued: { "date-parts": [[2021, 7, 15]] },
		volume: "596",
		issue: "7873",
		page: "583-589",
	},
};

const ALPHAFOLD_OPENALEX = {
	doi: "https://doi.org/10.1038/s41586-021-03819-2",
	title: "Highly accurate protein structure prediction with AlphaFold",
	publication_year: 2021,
	is_retracted: false,
	authorships: [{ author: { display_name: "John Jumper" } }],
	biblio: { volume: "596", issue: "7873", first_page: "583", last_page: "589" },
};

const ALPHAFOLD_EPMC = {
	resultList: {
		result: [
			{
				pmid: "34265844",
				doi: "10.1038/s41586-021-03819-2",
				pubYear: "2021",
				pubTypeList: { pubType: ["Journal Article"] },
			},
		],
	},
};

const mockRetractedFetch: typeof fetch = async (input) => {
	const url = String(input);
	if (url.includes("api.crossref.org/works/")) return jsonResponse(RETRACTED_CROSSREF);
	if (url.includes("api.openalex.org/works/")) return jsonResponse(RETRACTED_OPENALEX);
	if (url.includes("europepmc/webservices/rest/search")) return jsonResponse(RETRACTED_EPMC);
	return jsonResponse({ error: "unexpected" }, 404);
};

const mockMixedFetch: typeof fetch = async (input) => {
	const url = String(input);
	if (url.includes("10.9999%2Ffake.hallucinated")) {
		return url.includes("europepmc") ? jsonResponse({ resultList: { result: [] } }) : jsonResponse({}, 404);
	}
	if (url.includes("10.1038%2Fs41586-021-03819-2")) {
		if (url.includes("api.crossref.org")) return jsonResponse(ALPHAFOLD_CROSSREF);
		if (url.includes("api.openalex.org")) return jsonResponse(ALPHAFOLD_OPENALEX);
		if (url.includes("europepmc")) return jsonResponse(ALPHAFOLD_EPMC);
	}
	return jsonResponse({ resultList: { result: [] } }, 404);
};

const mockNoticesFetch: typeof fetch = async (input) => {
	const url = String(input);
	if (url.includes("10.1000%2Fconcern") && url.includes("api.crossref.org")) {
		return jsonResponse({
			message: {
				DOI: "10.1000/concern",
				title: ["Questionable blot study"],
				author: [{ family: "Lee" }],
				issued: { "date-parts": [[2022]] },
				"updated-by": [{ DOI: "10.1000/eoc", type: "expression_of_concern", source: "publisher" }],
			},
		});
	}
	if (url.includes("10.1000%2Ferratum") && url.includes("api.crossref.org")) {
		return jsonResponse({
			message: {
				DOI: "10.1000/erratum",
				title: ["Corrected figure legend"],
				author: [{ family: "Chen" }],
				issued: { "date-parts": [[2021]] },
				"updated-by": [{ DOI: "10.1000/err", type: "erratum", source: "publisher" }],
			},
		});
	}
	return jsonResponse({ resultList: { result: [] } }, url.includes("europepmc") ? 200 : 404);
};

it("classifies known retracted paper 10.1016/S0140-6736(20)31180-6 as RETRACTED across all three sources", async () => {
	const res = await citationVerify(
		{ citations: [{ doi: "10.1016/S0140-6736(20)31180-6", firstAuthor: "Mehra", year: 2020 }] },
		undefined,
		{ fetch: mockRetractedFetch, assertUrl: allowHttps },
	);
	expect(res.details.summary).toMatchObject({ retracted: 1, verified: 0 });
	const item = res.details.results[0];
	expect(item?.verdict).toBe("RETRACTED");
	expect(item?.notices.map((n) => n.source)).toEqual(
		expect.arrayContaining([
			"retraction-watch",
			"openalex",
			"europepmc:pubType",
			"europepmc:commentCorrection",
		]),
	);
	expect(item?.notices.some((n) => n.doi === "10.1016/s0140-6736(20)31324-6")).toBe(true);
});

it("classifies fake 404 DOI as NOT_FOUND, tampered metadata as MISMATCH, and clean record as VERIFIED", async () => {
	const res = await citationVerify(
		{
			citations: [
				{ doi: "10.9999/fake.hallucinated", title: "Imaginary paper", year: 2025 },
				{
					doi: "10.1038/s41586-021-03819-2",
					title: "Highly accurate protein structure prediction with AlphaFold",
					firstAuthor: "Smith",
					year: 2023,
					volume: "999",
				},
				{
					doi: "10.1038/s41586-021-03819-2",
					title: "Highly accurate protein structure prediction with AlphaFold",
					firstAuthor: "Jumper",
					year: 2021,
					volume: "596",
					issue: "7873",
					pages: "583–589",
				},
			],
		},
		undefined,
		{ fetch: mockMixedFetch, assertUrl: allowHttps },
	);
	expect(res.details.summary).toEqual({
		verified: 1,
		retracted: 0,
		concern: 0,
		corrected: 0,
		mismatch: 1,
		notFound: 1,
		unverified: 0,
	});
	expect(res.details.results[0]?.verdict).toBe("NOT_FOUND");
	expect(res.details.results[1]?.verdict).toBe("MISMATCH");
	expect(res.details.results[1]?.mismatches).toEqual(
		expect.arrayContaining([
			expect.stringContaining("firstAuthor"),
			expect.stringContaining("year"),
			expect.stringContaining("volume"),
		]),
	);
	expect(res.details.results[2]?.verdict).toBe("VERIFIED");
});

it("classifies expression of concern as CONCERN and erratum as CORRECTED", async () => {
	const res = await citationVerify(
		{
			citations: [
				{ doi: "10.1000/concern", firstAuthor: "Lee", year: 2022 },
				{ doi: "10.1000/erratum", firstAuthor: "Chen", year: 2021 },
			],
		},
		undefined,
		{ fetch: mockNoticesFetch, assertUrl: allowHttps },
	);
	expect(res.details.results[0]?.verdict).toBe("CONCERN");
	expect(res.details.results[1]?.verdict).toBe("CORRECTED");
});

it("enforces the 25-item batch cap and blocks private/loopback endpoints via SSRF guard", async () => {
	await expect(
		citationVerify({ citations: Array.from({ length: 26 }, () => ({ doi: "10.1000/x" })) }, undefined, {
			fetch: mockNoticesFetch,
			assertUrl: allowHttps,
		}),
	).rejects.toThrow(/at most 25 citations/);

	let called = false;
	const ssrfFetch: typeof fetch = async () => {
		called = true;
		return jsonResponse({});
	};
	const ssrfRes = await citationVerify({ citations: [{ doi: "10.1000/ssrf" }] }, undefined, {
		fetch: ssrfFetch,
		endpoints: {
			crossref: "http://127.0.0.1:9001",
			openalex: "http://10.0.0.1:9002",
			europepmc: "http://169.254.169.254",
		},
	});
	expect(called).toBe(false);
	expect(ssrfRes.details.results[0]?.verdict).toBe("UNVERIFIED");
	expect(ssrfRes.details.results[0]?.sourceStatus).toEqual({
		crossref: "error",
		openalex: "error",
		europepmc: "error",
	});
	expect(ssrfRes.details.results[0]?.sourceErrors?.crossref).toMatch(
		/Blocked URL: private address 127\.0\.0\.1/,
	);
});

it("distinguishes network/5xx degradation (UNVERIFIED) from authoritative 404 (NOT_FOUND)", async () => {
	// Crossref 503 + OpenAlex 429 + Europe PMC 200 empty -> must NOT accuse DOI of being fake (NOT_FOUND).
	const degradedFetch: typeof fetch = async (input) => {
		const url = String(input);
		if (url.includes("api.crossref.org")) return jsonResponse({ error: "unavailable" }, 503);
		if (url.includes("api.openalex.org")) return jsonResponse({ error: "rate limited" }, 429);
		return jsonResponse({ resultList: { result: [] } }, 200);
	};
	const degraded = await citationVerify({ citations: [{ doi: "10.1038/s41586-021-03819-2" }] }, undefined, {
		fetch: degradedFetch,
		assertUrl: allowHttps,
	});
	expect(degraded.details.summary.unverified).toBe(1);
	expect(degraded.details.summary.notFound).toBe(0);
	expect(degraded.details.results[0]?.verdict).toBe("UNVERIFIED");
	expect(degraded.details.results[0]?.sourceStatus).toEqual({
		crossref: "error",
		openalex: "error",
		europepmc: "not_found",
	});

	// Crossref explicit 404 + OpenAlex 404 + Europe PMC 503 -> authoritative 404 => NOT_FOUND with error recorded.
	const authoritative404Fetch: typeof fetch = async (input) => {
		const url = String(input);
		if (url.includes("europepmc")) return jsonResponse({ error: "down" }, 503);
		return jsonResponse({}, 404);
	};
	const fake = await citationVerify({ citations: [{ doi: "10.9999/fake.doi" }] }, undefined, {
		fetch: authoritative404Fetch,
		assertUrl: allowHttps,
	});
	expect(fake.details.results[0]?.verdict).toBe("NOT_FOUND");
	expect(fake.details.results[0]?.sourceStatus).toEqual({
		crossref: "not_found",
		openalex: "not_found",
		europepmc: "error",
	});
	expect(fake.details.results[0]?.sourceErrors?.europepmc).toContain("HTTP 503");

	// PMID-only when Europe PMC errors -> UNVERIFIED; when Europe PMC returns empty -> NOT_FOUND.
	const pmidDown = await citationVerify({ citations: [{ pmid: "99999999" }] }, undefined, {
		fetch: async () => jsonResponse({ error: "down" }, 503),
		assertUrl: allowHttps,
	});
	expect(pmidDown.details.results[0]?.verdict).toBe("UNVERIFIED");
	const pmidMissing = await citationVerify({ citations: [{ pmid: "99999999" }] }, undefined, {
		fetch: async () => jsonResponse({ resultList: { result: [] } }, 200),
		assertUrl: allowHttps,
	});
	expect(pmidMissing.details.results[0]?.verdict).toBe("NOT_FOUND");
});
