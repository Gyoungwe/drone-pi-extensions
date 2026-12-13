import type { ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { literatureSearch } from "../src/web/literature-search.js";
import { loopback } from "./loopback.js";

/** Answers shaped like the three public APIs, served from one loopback stand-in. */
const OPENALEX = {
	meta: { count: 1234 },
	results: [
		{
			id: "https://openalex.org/W1",
			doi: "https://doi.org/10.1000/oa1",
			display_name: "CRISPR  screens in\nyeast",
			publication_year: 2021,
			authorships: [
				{ author: { display_name: "Ada Lovelace" } },
				{ author: { display_name: "Alan Turing" } },
			],
			primary_location: {
				source: { display_name: "Nature" },
				landing_page_url: "https://nature.example/oa1",
			},
		},
	],
};
const CROSSREF = {
	message: {
		"total-results": 56,
		items: [
			{
				DOI: "10.1000/cr1",
				title: ["Yeast CRISPR review"],
				author: [{ given: "Grace", family: "Hopper" }],
				issued: { "date-parts": [[2020, 5]] },
				"container-title": ["Cell"],
				URL: "https://doi.org/10.1000/cr1",
			},
		],
	},
};
const ESEARCH = { esearchresult: { count: "7", idlist: ["111", "222"] } };
const ESUMMARY = {
	result: {
		uids: ["111", "222"],
		"111": {
			title: "PubMed paper one.",
			authors: [{ name: "Curie M" }],
			pubdate: "2019 Mar 4",
			fulljournalname: "Genetics",
			articleids: [{ idtype: "doi", value: "10.1000/pm1" }],
		},
		"222": { title: "PubMed paper two.", authors: [], pubdate: "2018", source: "Yeast" },
	},
};

function reply(response: ServerResponse, status: number, body: unknown) {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

const ANSWERS: Record<string, unknown> = {
	openalex: OPENALEX,
	crossref: CROSSREF,
	esearch: ESEARCH,
	esummary: ESUMMARY,
};

/** One stand-in for all three APIs: PubMed by path, OpenAlex (`search`) and Crossref (`query`) by parameter. */
function startStandIn(requests: URL[], failing: Set<string>) {
	return loopback((request, response) => {
		const url = new URL(request.url ?? "/", "http://stand-in");
		requests.push(url);
		const pubmed = /esearch|esummary/u.exec(url.pathname)?.[0];
		const provider = pubmed ?? (url.searchParams.has("search") ? "openalex" : "crossref");
		if (failing.has(provider)) reply(response, 503, { error: "down" });
		else reply(response, 200, ANSWERS[provider]);
	});
}

/** Every request of the first search: the query, the years and the limit, nothing else. */
const SENT = [
	"/works?search=yeast+crispr&per-page=2&select=id%2Cdoi%2Cdisplay_name%2Cpublication_year%2Cauthorships%2Cprimary_location&filter=from_publication_date%3A2018-01-01%2Cto_publication_date%3A2021-12-31",
	"/works?query=yeast+crispr&rows=2&select=DOI%2Ctitle%2Cauthor%2Cissued%2Ccontainer-title%2CURL%2Cabstract&filter=from-pub-date%3A2018%2Cuntil-pub-date%3A2021",
	"/entrez/eutils/esearch.fcgi?db=pubmed&term=yeast+crispr&retmode=json&retmax=2&datetype=pdat&mindate=2018&maxdate=2021",
	"/entrez/eutils/esummary.fcgi?db=pubmed&id=111%2C222&retmode=json",
];
const RECEIPTS = ["openalex", "crossref", "pubmed"].map((provider, index) => ({
	provider,
	query: "yeast crispr",
	years: { from: 2018, to: 2021 },
	limit: 2,
	status: "ok",
	total: [1234, 56, 7][index],
	returned: [1, 1, 2][index],
	retrievedAt: "2026-12-03T00:00:00.000Z",
}));
const HITS = [
	{
		provider: "openalex",
		title: "CRISPR screens in yeast",
		authors: ["Ada Lovelace", "Alan Turing"],
		year: 2021,
		venue: "Nature",
		doi: "10.1000/oa1",
		url: "https://nature.example/oa1",
	},
	{
		provider: "crossref",
		title: "Yeast CRISPR review",
		authors: ["Grace Hopper"],
		year: 2020,
		venue: "Cell",
		doi: "10.1000/cr1",
		url: "https://doi.org/10.1000/cr1",
	},
	{
		provider: "pubmed",
		title: "PubMed paper one.",
		authors: ["Curie M"],
		year: 2019,
		venue: "Genetics",
		doi: "10.1000/pm1",
		url: "https://pubmed.ncbi.nlm.nih.gov/111/",
		pmid: "111",
	},
	{
		provider: "pubmed",
		title: "PubMed paper two.",
		authors: [],
		year: 2018,
		venue: "Yeast",
		url: "https://pubmed.ncbi.nlm.nih.gov/222/",
		pmid: "222",
	},
];

describe("literature_search against a loopback stand-in of OpenAlex, Crossref and PubMed", () => {
	let server: Awaited<ReturnType<typeof loopback>>;
	const requests: URL[] = [];
	const failing = new Set<string>();
	const ports = () => ({
		fetch,
		endpoints: { openalex: server.url, crossref: server.url, pubmed: server.url },
		assertUrl: async (rawUrl: string) => new URL(rawUrl),
		now: () => new Date("2026-12-03T00:00:00Z"),
	});

	beforeAll(async () => {
		server = await startStandIn(requests, failing);
	});
	afterAll(() => server.close());

	it("returns structured hits and one receipt per provider, sending only the query, years and limit", async () => {
		requests.length = 0;
		const result = await literatureSearch(
			{ query: "yeast crispr", years: { from: 2018, to: 2021 }, limit: 2 },
			undefined,
			ports(),
		);
		const sent = requests.map((url) => `${url.pathname}?${url.searchParams}`);
		expect(sent.sort()).toEqual([...SENT].sort());
		const { receipts, hits } = result.details;
		expect(receipts).toEqual(RECEIPTS);
		expect(hits).toEqual(HITS);
	});

	it("records a failing provider in its receipt and keeps the others", async () => {
		failing.add("crossref");
		try {
			const result = await literatureSearch(
				{ query: "q", providers: ["crossref", "openalex"] },
				undefined,
				ports(),
			);
			expect(result.details).toMatchObject({
				receipts: [
					{ provider: "crossref", status: "error", returned: 0, error: expect.stringContaining("HTTP 503") },
					{ provider: "openalex", status: "ok", returned: 1 },
				],
			});
		} finally {
			failing.clear();
		}
	});

	it("fails when every provider fails, and rejects bad input before any request", async () => {
		failing.add("openalex");
		try {
			await expect(
				literatureSearch({ query: "q", providers: ["openalex"] }, undefined, ports()),
			).rejects.toThrow(/every provider failed: openalex: HTTP 503/);
		} finally {
			failing.clear();
		}
		requests.length = 0;
		await expect(literatureSearch({ query: "  " }, undefined, ports())).rejects.toThrow(/give a query/);
		await expect(
			literatureSearch({ query: "q", providers: ["scholar" as "openalex"] }, undefined, ports()),
		).rejects.toThrow(/unknown provider scholar/);
		await expect(
			literatureSearch({ query: "q", years: { from: 2022, to: 2020 } }, undefined, ports()),
		).rejects.toThrow(/after/);
		expect(requests).toHaveLength(0);
	});
});
