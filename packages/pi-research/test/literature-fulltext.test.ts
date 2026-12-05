import { expect, it } from "vitest";
import { literatureFulltext, parseJatsArticle } from "../src/web/literature-fulltext.js";

const SAMPLE_JATS_NO_SEC_TYPE = `<?xml version="1.0" encoding="UTF-8"?>
<article>
  <front>
    <journal-meta><journal-title-group><journal-title>Nature Communications</journal-title></journal-title-group></journal-meta>
    <article-meta>
      <title-group><article-title>Spatial transcriptomics of mouse cortex</article-title></title-group>
      <abstract><p>We profile mouse cortex spatial gene expression.</p></abstract>
    </article-meta>
  </front>
  <body>
    <sec>
      <title>Introduction</title>
      <p>Cortical layers have distinct transcriptional programs.</p>
    </sec>
    <sec>
      <title>Materials and Methods</title>
      <p>Tissue sections were sequenced at 10 micron resolution.</p>
      <sec>
        <title>Data preprocessing</title>
        <p>Reads were aligned with STARsolo.</p>
      </sec>
    </sec>
    <sec>
      <title>Results</title>
      <p>We identified 18 spatially restricted cell types.</p>
    </sec>
    <sec sec-type="ack">
      <title>Acknowledgments</title>
      <p>Supported by NIH grant R01.</p>
    </sec>
  </body>
</article>`;

const UNPAYWALL_GOLD = {
	is_oa: true,
	oa_status: "gold",
	best_oa_location: {
		url: "https://publisher.example/paper.pdf",
		url_for_pdf: "https://publisher.example/paper.pdf",
		url_for_landing_page: "https://publisher.example/paper",
		license: "cc-by",
		host_type: "publisher",
		version: "publishedVersion",
	},
	oa_locations: [
		{
			url: "https://publisher.example/paper.pdf",
			url_for_pdf: "https://publisher.example/paper.pdf",
			license: "cc-by",
		},
	],
};

const allowHttps = async (rawUrl: string) => new URL(rawUrl);

function makeCascadeFetch(seen: string[], xmlBody: string): typeof fetch {
	return async (input) => {
		const url = String(input);
		seen.push(url);
		if (url.includes("/europepmc/webservices/rest/search")) {
			return new Response(
				JSON.stringify({
					resultList: {
						result: [
							{ pmcid: "PMC7255293", pmid: "32450107", doi: "10.1038/s41467-020-00001-0", isOpenAccess: "Y" },
						],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.endsWith("/europepmc/webservices/rest/PMC7255293/fullTextXML")) {
			return new Response(xmlBody, { status: 200, headers: { "content-type": "application/xml" } });
		}
		return new Response("Not Found", { status: 404 });
	};
}

it("fetches /{pmcid}/fullTextXML without /PMC/ prefix and matches sections by <title> when @sec-type is absent", async () => {
	const seen: string[] = [];
	const mockFetch = makeCascadeFetch(seen, SAMPLE_JATS_NO_SEC_TYPE);
	const res = await literatureFulltext({ pmcid: "7255293", sections: ["methods", "results"] }, undefined, {
		fetch: mockFetch,
		assertUrl: allowHttps,
	});
	expect(seen).toEqual(["https://www.ebi.ac.uk/europepmc/webservices/rest/PMC7255293/fullTextXML"]);
	expect(seen[0]).not.toContain("/PMC/PMC");
	expect(res.details).toMatchObject({
		status: "fulltext",
		source: "europepmc_jats_xml",
		pmcid: "PMC7255293",
		title: "Spatial transcriptomics of mouse cortex",
		journal: "Nature Communications",
		matchedSections: ["Materials and Methods", "Results"],
		truncated: false,
	});
	if (res.details.status !== "fulltext") throw new Error("expected fulltext");
	expect(res.details.outline).toHaveLength(5);
	expect(res.details.text).toContain("STARsolo");
	expect(res.details.text).toContain("18 spatially restricted cell types");
	expect(res.details.text).not.toContain("Cortical layers have distinct");
});

it("cascades DOI -> Europe PMC search -> PMCID JATS XML and truncates at maxChars", async () => {
	const seen: string[] = [];
	const longXml = SAMPLE_JATS_NO_SEC_TYPE.replace(
		"We identified 18 spatially restricted cell types.",
		"A".repeat(2500),
	);
	const res = await literatureFulltext(
		{ doi: "https://doi.org/10.1038/s41467-020-00001-0", maxChars: 1000 },
		undefined,
		{ fetch: makeCascadeFetch(seen, longXml), assertUrl: allowHttps },
	);
	expect(seen[0]).toContain("/europepmc/webservices/rest/search");
	expect(seen[1]).toBe("https://www.ebi.ac.uk/europepmc/webservices/rest/PMC7255293/fullTextXML");
	expect(res.details).toMatchObject({ status: "fulltext", truncated: true });
	if (res.details.status !== "fulltext") throw new Error("expected fulltext");
	expect(res.details.text).toContain("[truncated: 1000 of");
});

it("falls back to Unpaywall legal OA metadata when Europe PMC XML is unavailable", async () => {
	const mockFetch: typeof fetch = async (input) => {
		const url = String(input);
		if (url.includes("/europepmc/webservices/rest/search"))
			return new Response(JSON.stringify({ resultList: { result: [] } }), { status: 200 });
		if (url.includes("api.unpaywall.org/v2/"))
			return new Response(JSON.stringify(UNPAYWALL_GOLD), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		return new Response("Not Found", { status: 404 });
	};
	const res = await literatureFulltext({ doi: "10.1038/s41586-020-00001-1" }, undefined, {
		fetch: mockFetch,
		contactEmail: "lab@example.org",
		assertUrl: allowHttps,
	});
	expect(res.details).toMatchObject({
		status: "oa_metadata_only",
		source: "unpaywall",
		isOpenAccess: true,
		oaStatus: "gold",
		bestOaLocation: { pdfUrl: "https://publisher.example/paper.pdf", license: "cc-by" },
	});
});

it("rejects invalid inputs and blocks private/loopback endpoints via SSRF guard", async () => {
	await expect(literatureFulltext({}, undefined, { fetch, assertUrl: allowHttps })).rejects.toThrow(
		/provide at least one of pmcid, pmid, or doi/,
	);
	await expect(
		literatureFulltext({ pmcid: "not-a-pmc" }, undefined, { fetch, assertUrl: allowHttps }),
	).rejects.toThrow(/invalid pmcid/);
	let called = false;
	const mockFetch: typeof fetch = async () => {
		called = true;
		return new Response("", { status: 200 });
	};
	await expect(
		literatureFulltext({ pmcid: "PMC7255293" }, undefined, {
			fetch: mockFetch,
			endpoints: { europepmc: "http://127.0.0.1:8080" },
		}),
	).rejects.toThrow(/Blocked URL: private address 127\.0\.0\.1/);
	expect(called).toBe(false);
});

it("safely handles self-closing <sec/>, DTD/XXE entities, out-of-range numeric entities, deep nesting, and byte caps", async () => {
	const trickyXml = `<?xml version="1.0"?>
<!DOCTYPE article [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<article>
  <front><article-meta><title-group><article-title>Safe &amp; Sound &#99999999; &#x110000;</article-title></title-group></article-meta></front>
  <body>
    <!-- <sec><title>Commented</title></sec> -->
    <sec id="empty" />
    <sec>
      <title>Methods</title>
      <p>No XXE expansion: &xxe; and valid entity &#65;.</p>
    </sec>
  </body>
</article>`;
	const parsed = parseJatsArticle(trickyXml);
	expect(parsed.title).toContain("Safe & Sound");
	expect(parsed.title).toContain("&#99999999;");
	expect(parsed.sections).toHaveLength(1);
	expect(parsed.sections[0]?.title).toBe("Methods");
	expect(parsed.sections[0]?.text).toContain("&xxe;");
	expect(parsed.sections[0]?.text).toContain("valid entity A.");

	const deepXml = `<article><body>${"<sec>".repeat(70)}<p>deep</p>${"</sec>".repeat(70)}</body></article>`;
	expect(() => parseJatsArticle(deepXml)).toThrow(/nesting depth exceeded/u);

	const hugeFetch: typeof fetch = async () =>
		new Response(`<article><body><p>${"X".repeat(4096)}</p></body></article>`, {
			status: 200,
			headers: { "content-type": "application/xml" },
		});
	await expect(
		literatureFulltext({ pmcid: "PMC7255293" }, undefined, {
			fetch: hugeFetch,
			assertUrl: allowHttps,
			maxResponseBytes: 512,
		}),
	).rejects.toThrow(/exceeded 512 bytes limit/u);
});
