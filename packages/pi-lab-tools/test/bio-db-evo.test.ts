import { describe, expect, it, vi } from "vitest";
import { makeBioDatabaseTool } from "../src/bio/databases.js";
import { parseBoldNdjson } from "../src/bio/databases-evo.js";

const SAMPLE_GENOME_REPORT = {
	accession: "GCF_000001405.40",
	paired_accession: "GCA_000001405.29",
	organism: { tax_id: 9606, organism_name: "Homo sapiens" },
	assembly_info: { assembly_level: "Chromosome", assembly_name: "GRCh38.p14" },
	assembly_stats: {
		total_sequence_length: "3099750718",
		contig_n50: 57879411,
		scaffold_n50: 67794873,
	},
};

function makeGeoSamplesheetFetch() {
	return vi.fn(async (url: string) => {
		if (url.includes("esearch.fcgi") && url.includes("db=gds")) {
			return { status: 200, text: JSON.stringify({ esearchresult: { idlist: ["200060424"] } }) };
		}
		if (url.includes("esummary.fcgi") && url.includes("200060424")) {
			return {
				status: 200,
				text: JSON.stringify({
					result: {
						uids: ["200060424"],
						"200060424": { accession: "GSE60424", bioproject: "PRJNA258216" },
					},
				}),
			};
		}
		if (url.includes("ena/portal/api/filereport") && url.includes("accession=PRJNA258216")) {
			return {
				status: 200,
				text: JSON.stringify([
					{
						run_accession: "SRR1734988",
						sample_accession: "SAMN03254116",
						sample_alias: "Patient 01 rep1",
						experiment_alias: "exp1",
						library_layout: "PAIRED",
						library_strategy: "RNA-Seq",
						fastq_ftp:
							"ftp.sra.ebi.ac.uk/vol1/fastq/SRR173/SRR1734988/SRR1734988_1.fastq.gz;ftp.sra.ebi.ac.uk/vol1/fastq/SRR173/SRR1734988/SRR1734988_2.fastq.gz",
						fastq_md5: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					},
					{
						run_accession: "SRR1734989",
						sample_accession: "SAMN03254117",
						sample_alias: "Control_02",
						experiment_alias: "exp2",
						library_layout: "SINGLE",
						library_strategy: "RNA-Seq",
						fastq_ftp: "ftp.sra.ebi.ac.uk/vol1/fastq/SRR173/SRR1734989/SRR1734989.fastq.gz",
						fastq_md5: "cccccccccccccccccccccccccccccccc",
					},
				]),
			};
		}
		return { status: 404, text: "" };
	});
}

function makeEvoFetch(requestedUrls: string[]) {
	return vi.fn(async (url: string) => {
		requestedUrls.push(url);
		if (url.includes("/datasets/v2/genome/")) {
			return { status: 200, text: JSON.stringify({ reports: [SAMPLE_GENOME_REPORT] }) };
		}
		if (url.includes("/datasets/v2/taxonomy/taxon/")) {
			return {
				status: 200,
				text: JSON.stringify({
					reports: [
						{
							taxonomy: {
								tax_id: 9606,
								rank: "SPECIES",
								current_scientific_name: { name: "Homo sapiens", authority: "Linnaeus, 1758" },
								classification: {
									kingdom: { name: "Metazoa", id: 33208 },
									species: { name: "Homo sapiens", id: 9606 },
								},
							},
						},
					],
				}),
			};
		}
		if (url.includes("api.gbif.org/v1/species/match")) {
			return {
				status: 200,
				text: JSON.stringify({
					usageKey: 2436436,
					scientificName: "Homo sapiens Linnaeus, 1758",
					status: "ACCEPTED",
					confidence: 99,
					matchType: "EXACT",
					kingdom: "Animalia",
					species: "Homo sapiens",
				}),
			};
		}
		if (url.includes("portal.boldsystems.org/api/query?")) {
			return { status: 200, text: JSON.stringify({ query_id: "tok123", extent_limit: 1000 }) };
		}
		if (url.includes("portal.boldsystems.org/api/documents/tok123/download")) {
			const rows = [
				{
					processid: "PROC001",
					sampleid: "SAMP001",
					bin_uri: "BOLD:AAA1831",
					species: "Danaus plexippus",
					marker_code: "COI-5P",
					nuc_basecount: 658,
					insdc_acs: "GU012345",
					"country/ocean": "Canada",
				},
				{ processid: "PROC002", sampleid: "SAMP002", bin_uri: "BOLD:AAA1831", species: "Danaus plexippus" },
			];
			return { status: 200, text: rows.map((r) => JSON.stringify(r)).join("\n") };
		}
		return { status: 404, text: "" };
	});
}

describe("bio_db evolutionary, taxonomy, and samplesheet upgrades", () => {
	it("resolves GSE -> Entrez GDS -> PRJNA -> ENA filereport -> nf-core/rnaseq samplesheet", async () => {
		const tool = makeBioDatabaseTool({ fetch: makeGeoSamplesheetFetch(), ncbiIntervalMs: 0 });
		const res = await tool.execute(
			"ss-1",
			{ source: "geo", action: "samplesheet", id: "GSE60424" },
			undefined,
			undefined,
			{} as never,
		);
		expect(res.details.resolvedAccession).toBe("PRJNA258216");
		expect(res.details.runs).toHaveLength(2);
		expect(res.details.runs?.[0]?.fastqFiles[0]?.md5).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
		expect(res.details.samplesheetCsv).toBe(
			[
				"sample,fastq_1,fastq_2,strandedness",
				"Patient_01_rep1,https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR173/SRR1734988/SRR1734988_1.fastq.gz,https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR173/SRR1734988/SRR1734988_2.fastq.gz,auto",
				"Control_02,https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR173/SRR1734989/SRR1734989.fastq.gz,,auto",
				"",
			].join("\n"),
		);
	});

	it("queries NCBI Datasets v2, Taxonomy v2, GBIF v1, and BOLD v5 NDJSON", async () => {
		const requestedUrls: string[] = [];
		const tool = makeBioDatabaseTool({ fetch: makeEvoFetch(requestedUrls), ncbiIntervalMs: 0 });
		const dsSearch = await tool.execute(
			"ds-1",
			{ source: "datasets", action: "search", query: "9606", limit: 5 },
			undefined,
			undefined,
			{} as never,
		);
		expect((dsSearch.content[0] as { text: string }).text).toContain("GCF_000001405.40");

		const dsFetch = await tool.execute(
			"ds-2",
			{ source: "datasets", action: "fetch", id: "GCF_000001405.40" },
			undefined,
			undefined,
			{} as never,
		);
		expect((dsFetch.content[0] as { text: string }).text).toContain(
			"include_annotation_type=GENOME_FASTA%2CGENOME_GFF%2CPROT_FASTA",
		);

		const tax = await tool.execute(
			"tx-1",
			{ source: "taxonomy", id: "9606" },
			undefined,
			undefined,
			{} as never,
		);
		expect((tax.content[0] as { text: string }).text).toContain("kingdom:Metazoa");

		const gbif = await tool.execute(
			"gb-1",
			{ source: "gbif", query: "Homo sapiens" },
			undefined,
			undefined,
			{} as never,
		);
		expect((gbif.content[0] as { text: string }).text).toContain("usageKey=2436436");

		const bold = await tool.execute(
			"bd-1",
			{ source: "bold", query: "Danaus plexippus", limit: 1 },
			undefined,
			undefined,
			{} as never,
		);
		expect((bold.content[0] as { text: string }).text).toContain("PROC001");
		expect((bold.content[0] as { text: string }).text).not.toContain("PROC002");
		expect(requestedUrls.some((u) => u.includes("query=tax%3Aspecies%3ADanaus+plexippus"))).toBe(true);
		expect(requestedUrls.some((u) => u.includes("v4.boldsystems.org"))).toBe(false);
	});
});

describe("parseBoldNdjson truncated stream handling", () => {
	it("handles truncated trailing NDJSON line from bounded BOLD v5 streams without crashing", () => {
		const ndjson = `${JSON.stringify({ processid: "PROC001", species: "Danaus plexippus" })}\n{"processid":"PROC002","nuc":"ACGT`;
		const parsed = parseBoldNdjson(ndjson, 10);
		expect(parsed.records).toHaveLength(1);
		expect(parsed.records[0]?.processid).toBe("PROC001");
		expect(parsed.totalLines).toBe(1);
		expect(() => parseBoldNdjson("<html>BOLD Offline</html>", 10)).toThrow();
	});
});
