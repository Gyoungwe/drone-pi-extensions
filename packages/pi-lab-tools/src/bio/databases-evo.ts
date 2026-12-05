/**
 * Pure URL builders, parsers, and formatters for evolutionary & comparative genomics
 * and taxonomy public APIs: NCBI Datasets REST v2 (genome & taxonomy), GBIF Species v1,
 * and BOLD Systems v5 Portal API.
 */

export const EVO_DB_ENDPOINTS = {
	datasets: "https://api.ncbi.nlm.nih.gov/datasets/v2",
	gbif: "https://api.gbif.org/v1",
	bold: "https://portal.boldsystems.org/api",
} as const;

export const DEFAULT_GENOME_ANNOTATION_TYPES = ["GENOME_FASTA", "GENOME_GFF", "PROT_FASTA"] as const;

export interface DatasetsGenomeReport {
	accession: string;
	currentAccession?: string;
	pairedAccession?: string;
	sourceDatabase?: string;
	organismName?: string;
	commonName?: string;
	taxId?: number;
	assemblyLevel?: string;
	assemblyName?: string;
	releaseDate?: string;
	totalSequenceLength?: string;
	contigN50?: number;
	scaffoldN50?: number;
	downloadUrl: string;
}

export interface TaxonomyRankEntry {
	name: string;
	id?: number;
}

export interface TaxonomyRecord {
	taxId?: number;
	rank?: string;
	scientificName?: string;
	authority?: string;
	commonName?: string;
	groupName?: string;
	lineage: Partial<
		Record<"kingdom" | "phylum" | "class" | "order" | "family" | "genus" | "species", TaxonomyRankEntry>
	>;
}

export interface GbifSpeciesMatch {
	usageKey?: number;
	scientificName?: string;
	canonicalName?: string;
	rank?: string;
	status?: string;
	confidence?: number;
	matchType?: string;
	kingdom?: string;
	phylum?: string;
	class?: string;
	order?: string;
	family?: string;
	genus?: string;
	species?: string;
}

export interface BoldBarcodeRecord {
	processid?: string;
	sampleid?: string;
	binUri?: string;
	taxid?: number;
	species?: string;
	genus?: string;
	family?: string;
	order?: string;
	class?: string;
	phylum?: string;
	kingdom?: string;
	markerCode?: string;
	nucBasecount?: number;
	insdcAcs?: string;
	countryOcean?: string;
	coord?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function datasetsTaxonUrl(taxon: string, limit: number): string {
	const search = new URLSearchParams({ page_size: String(limit) });
	return `${EVO_DB_ENDPOINTS.datasets}/genome/taxon/${encodeURIComponent(taxon)}/dataset_report?${search.toString()}`;
}

export function datasetsAccessionUrl(accession: string): string {
	return `${EVO_DB_ENDPOINTS.datasets}/genome/accession/${encodeURIComponent(accession)}/dataset_report`;
}

export function datasetsDownloadUrl(
	accession: string,
	includeAnnotationTypes: readonly string[] = DEFAULT_GENOME_ANNOTATION_TYPES,
): string {
	const types = includeAnnotationTypes.length ? includeAnnotationTypes : DEFAULT_GENOME_ANNOTATION_TYPES;
	const search = new URLSearchParams({ include_annotation_type: types.join(",") });
	return `${EVO_DB_ENDPOINTS.datasets}/genome/accession/${encodeURIComponent(accession)}/download?${search.toString()}`;
}

export function taxonomyTaxonUrl(taxon: string): string {
	return `${EVO_DB_ENDPOINTS.datasets}/taxonomy/taxon/${encodeURIComponent(taxon)}/dataset_report`;
}

export function gbifSpeciesMatchUrl(name: string): string {
	const search = new URLSearchParams({ name });
	return `${EVO_DB_ENDPOINTS.gbif}/species/match?${search.toString()}`;
}

export function normalizeBoldQuery(query: string): string {
	const trimmed = query.trim();
	if (/^[a-z_]+:/iu.test(trimmed)) return trimmed;
	return `tax:species:${trimmed}`;
}

export function boldQueryUrl(query: string): string {
	const search = new URLSearchParams({ query: normalizeBoldQuery(query), extent: "limited" });
	return `${EVO_DB_ENDPOINTS.bold}/query?${search.toString()}`;
}

export function boldDownloadUrl(queryId: string): string {
	const search = new URLSearchParams({ format: "json" });
	return `${EVO_DB_ENDPOINTS.bold}/documents/${encodeURIComponent(queryId)}/download?${search.toString()}`;
}

export function parseDatasetsReports(json: unknown): DatasetsGenomeReport[] {
	const root = asRecord(json);
	const reports = Array.isArray(root.reports) ? root.reports : [];
	return reports.map((item) => {
		const rec = asRecord(item);
		const organism = asRecord(rec.organism);
		const assemblyInfo = asRecord(rec.assembly_info);
		const assemblyStats = asRecord(rec.assembly_stats);
		const accession = asString(rec.accession) ?? asString(rec.current_accession) ?? "";
		return {
			accession,
			currentAccession: asString(rec.current_accession),
			pairedAccession: asString(rec.paired_accession),
			sourceDatabase: asString(rec.source_database),
			organismName: asString(organism.organism_name),
			commonName: asString(organism.common_name),
			taxId: asNumber(organism.tax_id),
			assemblyLevel: asString(assemblyInfo.assembly_level),
			assemblyName: asString(assemblyInfo.assembly_name),
			releaseDate: asString(assemblyInfo.release_date),
			totalSequenceLength:
				asString(assemblyStats.total_sequence_length) ??
				(asNumber(assemblyStats.total_sequence_length) !== undefined
					? String(assemblyStats.total_sequence_length)
					: undefined),
			contigN50: asNumber(assemblyStats.contig_n50),
			scaffoldN50: asNumber(assemblyStats.scaffold_n50),
			downloadUrl: accession ? datasetsDownloadUrl(accession) : "",
		};
	});
}

export function formatDatasetsReports(reports: readonly DatasetsGenomeReport[]): string[] {
	if (!reports.length) return ["NCBI Datasets: no matching genome assembly."];
	const lines = [`NCBI Datasets genomes: ${reports.length} report(s).`];
	for (const r of reports) {
		const parts = [
			r.accession,
			r.organismName ? `${r.organismName}${r.taxId ? ` (taxid:${r.taxId})` : ""}` : undefined,
			r.assemblyLevel ? `level=${r.assemblyLevel}` : undefined,
			r.assemblyName ? `name=${r.assemblyName}` : undefined,
			r.totalSequenceLength ? `size=${r.totalSequenceLength}` : undefined,
			r.contigN50 !== undefined ? `contig_n50=${r.contigN50}` : undefined,
			r.scaffoldN50 !== undefined ? `scaffold_n50=${r.scaffoldN50}` : undefined,
			r.pairedAccession ? `paired=${r.pairedAccession}` : undefined,
			r.downloadUrl ? `download=${r.downloadUrl}` : undefined,
		].filter(Boolean);
		lines.push(`- ${parts.join(" | ")}`);
	}
	return lines;
}

const LINEAGE_RANKS = ["kingdom", "phylum", "class", "order", "family", "genus", "species"] as const;

export function parseTaxonomyReports(json: unknown): TaxonomyRecord[] {
	const root = asRecord(json);
	const reports = Array.isArray(root.reports) ? root.reports : [];
	return reports.map((item) => {
		const tax = asRecord(asRecord(item).taxonomy);
		const current = asRecord(tax.current_scientific_name);
		const classification = asRecord(tax.classification);
		const lineage: TaxonomyRecord["lineage"] = {};
		for (const rank of LINEAGE_RANKS) {
			const entry = asRecord(classification[rank]);
			const name = asString(entry.name);
			if (name) lineage[rank] = { name, id: asNumber(entry.id) };
		}
		return {
			taxId: asNumber(tax.tax_id),
			rank: asString(tax.rank),
			scientificName: asString(current.name),
			authority: asString(current.authority),
			commonName: asString(tax.curator_common_name),
			groupName: asString(tax.group_name),
			lineage,
		};
	});
}

export function formatTaxonomyReports(records: readonly TaxonomyRecord[]): string[] {
	if (!records.length) return ["NCBI Taxonomy: no matching taxon."];
	return records.map((r) => {
		const lineageStr = LINEAGE_RANKS.map((rank) => {
			const entry = r.lineage[rank];
			return entry ? `${rank}:${entry.name}` : "";
		})
			.filter(Boolean)
			.join(" > ");
		const parts = [
			r.taxId !== undefined ? `tax_id=${r.taxId}` : undefined,
			r.scientificName,
			r.authority ? `authority=${r.authority}` : undefined,
			r.rank ? `rank=${r.rank}` : undefined,
			r.commonName ? `common=${r.commonName}` : undefined,
			lineageStr ? `lineage=[${lineageStr}]` : undefined,
		].filter(Boolean);
		return `- ${parts.join(" | ")}`;
	});
}

export function parseGbifMatch(json: unknown): GbifSpeciesMatch {
	const rec = asRecord(json);
	return {
		usageKey: asNumber(rec.usageKey),
		scientificName: asString(rec.scientificName),
		canonicalName: asString(rec.canonicalName),
		rank: asString(rec.rank),
		status: asString(rec.status),
		confidence: asNumber(rec.confidence),
		matchType: asString(rec.matchType),
		kingdom: asString(rec.kingdom),
		phylum: asString(rec.phylum),
		class: asString(rec.class),
		order: asString(rec.order),
		family: asString(rec.family),
		genus: asString(rec.genus),
		species: asString(rec.species),
	};
}

export function formatGbifMatch(record: GbifSpeciesMatch): string[] {
	if (!record.usageKey && record.matchType === "NONE") return ["GBIF Species: no match found."];
	const lineage = LINEAGE_RANKS.map((rank) => {
		const value = record[rank];
		return value ? `${rank}:${value}` : "";
	})
		.filter(Boolean)
		.join(" > ");
	const parts = [
		record.usageKey !== undefined ? `usageKey=${record.usageKey}` : undefined,
		record.scientificName,
		record.status ? `status=${record.status}` : undefined,
		record.matchType ? `matchType=${record.matchType}` : undefined,
		record.confidence !== undefined ? `confidence=${record.confidence}` : undefined,
		record.rank ? `rank=${record.rank}` : undefined,
		lineage ? `lineage=[${lineage}]` : undefined,
	].filter(Boolean);
	return [`- ${parts.join(" | ")}`];
}

export function parseBoldNdjson(
	ndjson: string,
	limit: number,
): { records: BoldBarcodeRecord[]; totalLines: number } {
	const rawLines = ndjson.split(/\r?\n/u).filter((line) => line.trim().length > 0);
	const records: BoldBarcodeRecord[] = [];
	const slice = rawLines.slice(0, limit);
	let droppedTrailing = false;
	for (let i = 0; i < slice.length; i++) {
		const line = slice[i] ?? "";
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			const isLastLine = i === rawLines.length - 1;
			if (isLastLine && records.length > 0) {
				droppedTrailing = true;
				break;
			}
			throw error;
		}
		const rec = asRecord(parsed);
		records.push({
			processid: asString(rec.processid),
			sampleid: asString(rec.sampleid),
			binUri: asString(rec.bin_uri),
			taxid: asNumber(rec.taxid),
			species: asString(rec.species),
			genus: asString(rec.genus),
			family: asString(rec.family),
			order: asString(rec.order),
			class: asString(rec.class),
			phylum: asString(rec.phylum),
			kingdom: asString(rec.kingdom),
			markerCode: asString(rec.marker_code),
			nucBasecount: asNumber(rec.nuc_basecount),
			insdcAcs: asString(rec.insdc_acs),
			countryOcean: asString(rec["country/ocean"]),
			coord: rec.coord,
		});
	}
	return { records, totalLines: droppedTrailing ? rawLines.length - 1 : rawLines.length };
}

export function formatBoldRecords(records: readonly BoldBarcodeRecord[], totalLines: number): string[] {
	if (!records.length) return ["BOLD v5: no matching barcode records."];
	const lines = [`BOLD v5 barcodes: showing ${records.length} of ${totalLines} record(s).`];
	for (const r of records) {
		const parts = [
			r.processid ? `processid=${r.processid}` : undefined,
			r.sampleid ? `sampleid=${r.sampleid}` : undefined,
			r.binUri ? `bin_uri=${r.binUri}` : undefined,
			r.species ? `species=${r.species}` : undefined,
			r.markerCode ? `marker=${r.markerCode}` : undefined,
			r.nucBasecount !== undefined ? `bp=${r.nucBasecount}` : undefined,
			r.insdcAcs ? `insdc=${r.insdcAcs}` : undefined,
			r.countryOcean ? `country=${r.countryOcean}` : undefined,
		].filter(Boolean);
		lines.push(`- ${parts.join(" | ")}`);
	}
	return lines;
}
