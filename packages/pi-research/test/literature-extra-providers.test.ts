import { expect, it } from "vitest";
import { literatureSearch } from "../src/web/literature-search.js";
import { defaultAssertPublicUrl } from "../src/web/public-http.js";

const allowHttps = async (rawUrl: string) => new URL(rawUrl);
const fixedNow = () => new Date("2026-12-06T00:00:00Z");

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

const EPMC_PREPRINT = {
	hitCount: 42,
	resultList: {
		result: [
			{
				id: "PPR123",
				source: "PPR",
				pmid: "22745249",
				pmcid: "PMC7255293",
				doi: "10.1101/2020.01.30.927871",
				title: "CRISPR preprint study",
				authorString: "Doudna J, Charpentier E.",
				pubYear: "2020",
				journalInfo: { journal: { title: "bioRxiv" } },
				isOpenAccess: "Y",
				citedByCount: 15,
				pubTypeList: { pubType: ["Preprint"] },
			},
		],
	},
};

const BIORXIV_DETAIL = {
	collection: [
		{
			doi: "10.1101/2020.01.30.927871",
			version: "1",
			title: "CRISPR preprint study",
			date: "2020-01-31",
			published: "NA",
		},
		{
			doi: "10.1101/2020.01.30.927871",
			version: "2",
			title: "CRISPR preprint study",
			authors: "Doudna, J.; Charpentier, E.",
			date: "2020-03-10",
			category: "genetics",
			abstract: "Updated abstract.",
			published: "10.1038/s41586-020-0001-1",
		},
	],
};

const ARXIV_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>3</opensearch:totalResults>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v1</id>
    <published>2024-01-20T00:00:00Z</published>
    <title>Single-cell RNA velocity modeling</title>
    <summary>Quantitative biology model for RNA velocity.</summary>
    <author><name>Jane Doe</name></author>
    <arxiv:doi>10.1093/bioinformatics/btab001</arxiv:doi>
    <arxiv:primary_category term="q-bio.QM"/>
    <link title="pdf" href="http://arxiv.org/pdf/2401.12345v1" rel="related" type="application/pdf"/>
  </entry>
</feed>`;

const EPMC_CRISPR = {
	hitCount: 1,
	resultList: {
		result: [
			{
				pmid: "22745249",
				doi: "10.1126/science.1225829",
				title: "A programmable dual-RNA-guided DNA endonuclease",
				authorString: "Jinek M, Chylinski K",
				pubYear: "2012",
				journalInfo: { journal: { title: "Science" } },
				isOpenAccess: "Y",
				citedByCount: 15000,
			},
		],
	},
};

const ICITE_PUBS = {
	data: [
		{
			pmid: 22745249,
			doi: "10.1126/science.1225829",
			year: 2012,
			title: "A programmable dual-RNA-guided DNA endonuclease",
			journal: "Science",
			citation_count: 15000,
			relative_citation_ratio: 142.5,
			nih_percentile: 99.9,
			apt: 0.95,
			is_clinical: false,
			human: 0.1,
			animal: 0.0,
			molecular_cellular: 0.9,
		},
	],
};

function makePreprintFetch(seen: string[]): typeof fetch {
	return async (input) => {
		const url = String(input);
		seen.push(url);
		if (url.includes("europepmc/webservices/rest/search")) return jsonResponse(EPMC_PREPRINT);
		if (url.includes("api.biorxiv.org/details/biorxiv/10.1101/2020.01.30.927871/na/json"))
			return jsonResponse(BIORXIV_DETAIL);
		return jsonResponse({ error: "unexpected" }, 404);
	};
}

const mockMultiSourceFetch: typeof fetch = async (input) => {
	const url = String(input);
	if (url.includes("export.arxiv.org/api/query"))
		return new Response(ARXIV_XML, { status: 200, headers: { "content-type": "application/atom+xml" } });
	if (url.includes("api.semanticscholar.org/graph/v1/paper/search"))
		return jsonResponse({ message: "Too Many Requests" }, 429);
	if (url.includes("europepmc/webservices/rest/search")) return jsonResponse(EPMC_CRISPR);
	if (url.includes("icite.od.nih.gov/api/pubs")) return jsonResponse(ICITE_PUBS);
	return jsonResponse({ error: "unexpected" }, 404);
};

it("searches bioRxiv via Europe PMC SRC:PPR and resolves preprint DOI to published journal DOI", async () => {
	const seen: string[] = [];
	const mockFetch = makePreprintFetch(seen);
	const kwRes = await literatureSearch({ query: "CRISPR", source: "biorxiv", limit: 5 }, undefined, {
		fetch: mockFetch,
		assertUrl: allowHttps,
		now: fixedNow,
	});
	expect(seen[0]).toContain("europepmc/webservices/rest/search");
	expect(new URL(seen[0] ?? "https://example.invalid").searchParams.get("query")).toBe(
		'SRC:PPR AND PUBLISHER:"bioRxiv" AND (CRISPR)',
	);
	expect(kwRes.details.hits[0]).toMatchObject({
		provider: "biorxiv",
		pmcid: "PMC7255293",
		isOpenAccess: true,
	});

	seen.length = 0;
	const doiRes = await literatureSearch(
		{ query: "10.1101/2020.01.30.927871", source: "biorxiv" },
		undefined,
		{
			fetch: mockFetch,
			assertUrl: allowHttps,
			now: fixedNow,
		},
	);
	expect(
		seen.some((u) => u.includes("api.biorxiv.org/details/biorxiv/10.1101/2020.01.30.927871/na/json")),
	).toBe(true);
	expect(doiRes.details.hits[0]).toMatchObject({
		provider: "biorxiv",
		publishedDoi: "10.1038/s41586-020-0001-1",
		preprintVersion: "2",
		preprintVersions: 2,
	});
});

it("parses arXiv Atom XML, handles Semantic Scholar 429 gracefully, and enriches PMIDs with NIH iCite", async () => {
	const res = await literatureSearch(
		{ query: "RNA velocity", providers: ["arxiv", "semanticscholar", "europepmc"], enrichIcite: true },
		undefined,
		{ fetch: mockMultiSourceFetch, assertUrl: allowHttps, now: fixedNow },
	);
	expect(res.details.receipts).toMatchObject([
		{ provider: "arxiv", status: "ok", total: 3, returned: 1 },
		{ provider: "semanticscholar", status: "error", error: expect.stringContaining("HTTP 429") },
		{ provider: "europepmc", status: "ok", total: 1, returned: 1 },
	]);
	expect(res.details.hits[0]).toMatchObject({
		provider: "arxiv",
		venue: "arXiv:q-bio.QM",
		openAccessPdf: "http://arxiv.org/pdf/2401.12345v1",
	});
	expect(res.details.hits[1]).toMatchObject({
		provider: "europepmc",
		pmid: "22745249",
		icite: { relativeCitationRatio: 142.5, nihPercentile: 99.9, apt: 0.95, molecularCellular: 0.9 },
	});
	expect(res.details.iciteEnriched).toBe(1);
});

it("supports standalone NIH iCite lookup and blocks private endpoints via ip-guard", async () => {
	const iciteStandalone = await literatureSearch({ query: "22745249", source: "icite" }, undefined, {
		fetch: mockMultiSourceFetch,
		assertUrl: allowHttps,
		now: fixedNow,
	});
	expect(iciteStandalone.details.hits[0]).toMatchObject({
		provider: "icite",
		pmid: "22745249",
		icite: { relativeCitationRatio: 142.5, nihPercentile: 99.9, apt: 0.95 },
	});

	let called = false;
	const ssrfFetch: typeof fetch = async () => {
		called = true;
		return jsonResponse({});
	};
	await expect(
		literatureSearch({ query: "crispr", source: "europepmc" }, undefined, {
			fetch: ssrfFetch,
			endpoints: { europepmc: "http://127.0.0.1:9999" },
			now: fixedNow,
		}),
	).rejects.toThrow(/Blocked URL: private address 127\.0\.0\.1/);
	expect(called).toBe(false);
});

it("blocks SSRF on 302 redirect hops and strips S2_API_KEY across cross-origin redirects", async () => {
	const guardWithMockPublic = async (rawUrl: string) => {
		const u = new URL(rawUrl);
		if (u.hostname === "api.semanticscholar.org" || u.hostname === "cdn.other.example") return u;
		return defaultAssertPublicUrl(rawUrl);
	};

	const redirectToPrivateFetch: typeof fetch = async () =>
		new Response("", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
	await expect(
		literatureSearch({ query: "crispr", source: "semanticscholar" }, undefined, {
			fetch: redirectToPrivateFetch,
			assertUrl: guardWithMockPublic,
			s2ApiKey: "secret-s2-key",
			now: fixedNow,
		}),
	).rejects.toThrow(/Blocked URL: private address 169\.254\.169\.254/);

	const seenHeaders: Array<{ url: string; apiKey: string | null }> = [];
	const crossOriginRedirectFetch: typeof fetch = async (input, init) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		seenHeaders.push({ url, apiKey: headers.get("x-api-key") });
		if (url.startsWith("https://api.semanticscholar.org/")) {
			return new Response("", {
				status: 302,
				headers: { location: "https://cdn.other.example/paper-search.json" },
			});
		}
		return jsonResponse({
			total: 1,
			data: [{ paperId: "p1", title: "Redirected paper", year: 2024, authors: [{ name: "Alice" }] }],
		});
	};
	const res = await literatureSearch({ query: "crispr", source: "semanticscholar" }, undefined, {
		fetch: crossOriginRedirectFetch,
		assertUrl: guardWithMockPublic,
		s2ApiKey: "secret-s2-key",
		now: fixedNow,
	});
	expect(res.details.hits).toHaveLength(1);
	expect(seenHeaders).toEqual([
		{ url: expect.stringContaining("api.semanticscholar.org"), apiKey: "secret-s2-key" },
		{ url: "https://cdn.other.example/paper-search.json", apiKey: null },
	]);
});
