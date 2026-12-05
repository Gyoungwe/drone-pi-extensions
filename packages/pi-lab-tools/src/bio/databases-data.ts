/**
 * Pure static catalog, URL builders, and response formatters for public biological databases:
 * NCBI E-utilities / GEO, UniProtKB, Ensembl, and ENA/SRA.
 */

import type { EnaRunRecord } from "./omics-manifest.js";

export type BioDbSource =
	| "ncbi"
	| "geo"
	| "uniprot"
	| "ensembl"
	| "ena"
	| "datasets"
	| "taxonomy"
	| "gbif"
	| "bold";
export type BioDbAction = "search" | "fetch" | "samplesheet";

export const NCBI_DATABASES = [
	"pubmed",
	"gene",
	"nuccore",
	"protein",
	"sra",
	"gds",
	"assembly",
	"taxonomy",
	"bioproject",
	"biosample",
] as const;

export const BIO_DB_ENDPOINTS = {
	ncbi: "https://eutils.ncbi.nlm.nih.gov/entrez/eutils",
	uniprot: "https://rest.uniprot.org/uniprotkb",
	ensembl: "https://rest.ensembl.org",
	ena: "https://www.ebi.ac.uk/ena/portal/api",
} as const;

const UNIPROT_FIELDS = "accession,id,protein_name,gene_names,organism_name,length,reviewed";
const ENA_RUN_FIELDS =
	"run_accession,study_accession,sample_accession,scientific_name,instrument_platform,library_strategy,library_layout,read_count,base_count,fastq_ftp,fastq_md5";

export interface BioDbDetails {
	v: 1;
	source: BioDbSource;
	action: BioDbAction;
	urls: string[];
	count?: number;
	truncated: boolean;
	resolvedAccession?: string;
	runs?: EnaRunRecord[];
	samplesheetCsv?: string;
}

export type BioDbFetch = (url: string, signal?: AbortSignal) => Promise<{ status: number; text: string }>;

function qs(values: Record<string, string | number | undefined>): string {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(values)) if (value !== undefined) search.set(key, String(value));
	return search.toString();
}

export function ncbiSearchUrl(db: string, term: string, limit: number): string {
	return `${BIO_DB_ENDPOINTS.ncbi}/esearch.fcgi?${qs({ db, term, retmode: "json", retmax: limit })}`;
}

export function ncbiSummaryUrl(db: string, ids: string[]): string {
	return `${BIO_DB_ENDPOINTS.ncbi}/esummary.fcgi?${qs({ db, id: ids.join(","), retmode: "json" })}`;
}

export function ncbiFastaUrl(db: string, id: string): string {
	return `${BIO_DB_ENDPOINTS.ncbi}/efetch.fcgi?${qs({ db, id, rettype: "fasta", retmode: "text" })}`;
}

export function uniprotSearchUrl(query: string, limit: number): string {
	return `${BIO_DB_ENDPOINTS.uniprot}/search?${qs({ query, format: "tsv", fields: UNIPROT_FIELDS, size: limit })}`;
}

export function uniprotEntryUrl(accession: string, format: "tsv" | "fasta"): string {
	return format === "fasta"
		? `${BIO_DB_ENDPOINTS.uniprot}/${encodeURIComponent(accession)}.fasta`
		: `${BIO_DB_ENDPOINTS.uniprot}/search?${qs({ query: `accession:${accession}`, format: "tsv", fields: `${UNIPROT_FIELDS},cc_function,go_p,xref_pdb` })}`;
}

export function ensemblSymbolUrl(species: string, symbol: string): string {
	return `${BIO_DB_ENDPOINTS.ensembl}/lookup/symbol/${encodeURIComponent(species)}/${encodeURIComponent(symbol)}?${qs({ "content-type": "application/json" })}`;
}

export function ensemblIdUrl(id: string): string {
	return `${BIO_DB_ENDPOINTS.ensembl}/lookup/id/${encodeURIComponent(id)}?${qs({ "content-type": "application/json" })}`;
}

export function ensemblSequenceUrl(id: string): string {
	return `${BIO_DB_ENDPOINTS.ensembl}/sequence/id/${encodeURIComponent(id)}?${qs({ "content-type": "text/x-fasta", type: "genomic" })}`;
}

export function ensemblReleaseUrl(): string {
	return `${BIO_DB_ENDPOINTS.ensembl}/info/data?${qs({ "content-type": "application/json" })}`;
}

export function enaSearchUrl(query: string, limit: number): string {
	return `${BIO_DB_ENDPOINTS.ena}/search?${qs({ result: "read_run", query, fields: ENA_RUN_FIELDS, format: "tsv", limit })}`;
}

export function enaFileReportUrl(accession: string): string {
	return `${BIO_DB_ENDPOINTS.ena}/filereport?${qs({ accession, result: "read_run", fields: ENA_RUN_FIELDS, format: "tsv" })}`;
}

/** Format NCBI esummary JSON into one concise summary line per UID. */
export function formatNcbiSummary(db: string, json: unknown): string[] {
	const result = (json as { result?: Record<string, unknown> } | undefined)?.result;
	if (!result) return [];
	const uids = Array.isArray(result.uids) ? (result.uids as string[]) : [];
	return uids.map((uid) => {
		const doc = (result[uid] ?? {}) as Record<string, unknown>;
		const pick = (...keys: string[]) =>
			keys
				.map((key) => doc[key])
				.filter((value) => value !== undefined && value !== null && value !== "")
				.map((value) => (typeof value === "object" ? JSON.stringify(value) : String(value)));
		let fields: string[];
		switch (db) {
			case "pubmed":
				fields = [
					...pick("title", "fulljournalname", "pubdate"),
					...((doc.articleids as { idtype: string; value: string }[] | undefined) ?? [])
						.filter((item) => item.idtype === "doi")
						.map((item) => `doi:${item.value}`),
				];
				break;
			case "gene":
				fields = pick("name", "description", "chromosome", "maplocation").concat(
					pick("organism").map((value) => {
						try {
							return (JSON.parse(value) as { scientificname?: string }).scientificname ?? value;
						} catch {
							return value;
						}
					}),
				);
				break;
			case "gds":
				fields = pick("accession", "title", "gdstype", "taxon", "n_samples", "pdat", "ftplink");
				break;
			case "sra":
				fields = pick("expxml").map((xml) =>
					xml
						.replaceAll(/<[^>]+>/gu, " ")
						.replaceAll(/\s+/gu, " ")
						.slice(0, 300),
				);
				break;
			case "assembly":
				fields = pick("assemblyaccession", "assemblyname", "speciesname", "assemblystatus", "seqreleasedate");
				break;
			default:
				fields = pick("caption", "accessionversion", "title", "name", "scientificname", "slen", "createdate");
		}
		return `- ${uid}: ${fields.join(" | ")}`;
	});
}

export function tsvToLines(tsv: string, limit = 50): { lines: string[]; count: number } {
	const rows = tsv.split(/\r?\n/u).filter(Boolean);
	if (rows.length <= 1) return { lines: [], count: 0 };
	const header = rows[0]?.split("\t") ?? [];
	const body = rows.slice(1, limit + 1);
	return {
		count: rows.length - 1,
		lines: body.map((row) => {
			const cells = row.split("\t");
			return `- ${header
				.map((name, index) => (cells[index] ? `${name}=${cells[index]}` : ""))
				.filter(Boolean)
				.join(" | ")}`;
		}),
	};
}

export function ensemblLine(record: Record<string, unknown>): string {
	const keys = [
		"id",
		"display_name",
		"biotype",
		"species",
		"assembly_name",
		"seq_region_name",
		"start",
		"end",
		"strand",
		"version",
		"description",
	];
	return `- ${keys
		.filter((key) => record[key] !== undefined && record[key] !== null)
		.map((key) => `${key}=${String(record[key])}`)
		.join(" | ")}`;
}
