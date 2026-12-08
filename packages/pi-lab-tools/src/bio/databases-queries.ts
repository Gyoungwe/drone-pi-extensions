import {
	type BioDbAction,
	enaFileReportUrl,
	enaSearchUrl,
	ensemblIdUrl,
	ensemblLine,
	ensemblReleaseUrl,
	ensemblSequenceUrl,
	ensemblSymbolUrl,
	formatNcbiSummary,
	NCBI_DATABASES,
	ncbiFastaUrl,
	ncbiSearchUrl,
	ncbiSummaryUrl,
	tsvToLines,
	uniprotEntryUrl,
	uniprotSearchUrl,
} from "./databases-data.js";
import {
	boldDownloadUrl,
	boldQueryUrl,
	datasetsAccessionUrl,
	datasetsTaxonUrl,
	formatBoldRecords,
	formatDatasetsReports,
	formatGbifMatch,
	formatTaxonomyReports,
	gbifSpeciesMatchUrl,
	parseBoldNdjson,
	parseDatasetsReports,
	parseGbifMatch,
	parseTaxonomyReports,
	taxonomyTaxonUrl,
} from "./databases-evo.js";
import { type EnaRunRecord, resolveOmicsSamplesheet } from "./omics-manifest.js";

export type BioDbCaller = (url: string, ncbi?: boolean) => Promise<string>;

export interface BioDbQueryInput {
	readonly source: "ncbi" | "geo" | "uniprot" | "ensembl" | "ena" | "datasets" | "taxonomy" | "gbif" | "bold";
	readonly action?: BioDbAction;
	readonly query?: string;
	readonly id?: string;
	readonly db?: string;
	readonly species?: string;
	readonly sequence?: boolean;
	readonly limit?: number;
}

export interface BioQueryResult {
	lines: string[];
	count?: number;
	resolvedAccession?: string;
	runs?: EnaRunRecord[];
	samplesheetCsv?: string;
}

async function queryNcbiOrGeo(
	input: BioDbQueryInput,
	action: BioDbAction,
	limit: number,
	call: BioDbCaller,
	needQuery: () => string,
	needId: () => string,
): Promise<{ lines: string[]; count: number }> {
	const db = input.source === "geo" ? "gds" : (input.db ?? "pubmed");
	if (!(NCBI_DATABASES as readonly string[]).includes(db))
		throw new Error(`Unsupported NCBI database "${db}"; use one of ${NCBI_DATABASES.join(", ")}`);
	const lines: string[] = [];
	let ids: string[];
	let count: number;
	if (action === "search") {
		const json = JSON.parse(await call(ncbiSearchUrl(db, needQuery(), limit), true)) as {
			esearchresult?: { count?: string; idlist?: string[] };
		};
		ids = json.esearchresult?.idlist ?? [];
		count = Number(json.esearchresult?.count ?? ids.length);
		lines.push(`NCBI ${db}: ${count} match(es); showing ${ids.length}.`);
	} else {
		const raw = needId();
		if (/^\d+$/u.test(raw)) ids = [raw];
		else {
			const json = JSON.parse(await call(ncbiSearchUrl(db, raw, 1), true)) as {
				esearchresult?: { idlist?: string[] };
			};
			ids = json.esearchresult?.idlist ?? [];
		}
		count = ids.length;
		if (!ids.length) lines.push(`NCBI ${db}: no record for ${raw}.`);
	}
	if (ids.length) lines.push(...formatNcbiSummary(db, JSON.parse(await call(ncbiSummaryUrl(db, ids), true))));
	if (action === "fetch" && input.sequence && ids[0] && (db === "nuccore" || db === "protein"))
		lines.push("", (await call(ncbiFastaUrl(db, ids[0]), true)).trim());
	return { lines, count };
}

async function queryEvoSource(
	input: BioDbQueryInput,
	action: BioDbAction,
	limit: number,
	call: BioDbCaller,
	needQuery: () => string,
	needId: () => string,
): Promise<BioQueryResult> {
	if (input.source === "datasets") {
		const url = action === "fetch" ? datasetsAccessionUrl(needId()) : datasetsTaxonUrl(needQuery(), limit);
		const raw = await call(url, true);
		const reports = raw ? parseDatasetsReports(JSON.parse(raw)) : [];
		return { count: reports.length, lines: formatDatasetsReports(reports) };
	}
	if (input.source === "taxonomy") {
		const target = (input.id ?? input.query ?? "").trim();
		if (!target) throw new Error("taxonomy requires id or query (taxid or scientific name)");
		const raw = await call(taxonomyTaxonUrl(target), true);
		const records = raw ? parseTaxonomyReports(JSON.parse(raw)) : [];
		return { count: records.length, lines: formatTaxonomyReports(records) };
	}
	if (input.source === "gbif") {
		const name = (input.query ?? input.id ?? "").trim();
		if (!name) throw new Error("gbif requires query or id (scientific name)");
		const raw = await call(gbifSpeciesMatchUrl(name));
		const match = raw ? parseGbifMatch(JSON.parse(raw)) : { matchType: "NONE" };
		return { count: match.usageKey ? 1 : 0, lines: formatGbifMatch(match) };
	}
	const queryTerm = (input.query ?? input.id ?? "").trim();
	if (!queryTerm) throw new Error("bold requires query or id (species name or BOLD query)");
	const queryRaw = await call(boldQueryUrl(queryTerm));
	const queryJson = queryRaw ? (JSON.parse(queryRaw) as { query_id?: string }) : {};
	if (!queryJson.query_id) return { count: 0, lines: ["BOLD v5: query returned no query_id."] };
	const ndjson = await call(boldDownloadUrl(queryJson.query_id));
	const { records, totalLines } = parseBoldNdjson(ndjson, limit);
	return { count: totalLines, lines: formatBoldRecords(records, totalLines) };
}

async function querySamplesheet(
	input: BioDbQueryInput,
	needId: () => string,
	call: BioDbCaller,
): Promise<BioQueryResult> {
	if (input.source !== "ena" && input.source !== "geo")
		throw new Error(`samplesheet action is only supported for ena or geo, got "${input.source}"`);
	const resolved = await resolveOmicsSamplesheet(needId(), call);
	const lines = [
		`ENA samplesheet (${resolved.resolutionPath.join(" -> ")}): ${resolved.runs.length} run(s).`,
		"",
		resolved.samplesheetCsv.trimEnd(),
	];
	return {
		count: resolved.runs.length,
		lines,
		resolvedAccession: resolved.resolvedAccession,
		runs: resolved.runs,
		samplesheetCsv: resolved.samplesheetCsv,
	};
}

async function queryEnsembl(
	input: BioDbQueryInput,
	action: BioDbAction,
	call: BioDbCaller,
	needQuery: () => string,
	needId: () => string,
): Promise<BioQueryResult> {
	const text =
		action === "search"
			? await call(ensemblSymbolUrl(input.species?.trim() || "homo_sapiens", needQuery()))
			: await call(ensemblIdUrl(needId()));
	const record = text ? (JSON.parse(text) as Record<string, unknown>) : null;
	const lines = [record ? ensemblLine(record) : "Ensembl: no matching record."];
	try {
		const info = JSON.parse(await call(ensemblReleaseUrl())) as { releases?: number[] };
		if (info.releases?.length) lines.push(`Ensembl release: ${info.releases.join(", ")}`);
	} catch {
		// Release metadata is optional.
	}
	if (record && input.sequence && typeof record.id === "string")
		lines.push("", (await call(ensemblSequenceUrl(record.id))).trim());
	return { count: record ? 1 : 0, lines };
}

export async function queryBioSource(
	input: BioDbQueryInput,
	action: BioDbAction,
	limit: number,
	call: BioDbCaller,
): Promise<BioQueryResult> {
	const needQuery = () => {
		if (!input.query?.trim()) throw new Error(`${input.source} search needs a query`);
		return input.query.trim();
	};
	const needId = () => {
		const value = (input.id ?? input.query ?? "").trim();
		if (!value) throw new Error(`${input.source} fetch needs an id`);
		return value;
	};
	if (action === "samplesheet") return querySamplesheet(input, needId, call);
	if (
		input.source === "datasets" ||
		input.source === "taxonomy" ||
		input.source === "gbif" ||
		input.source === "bold"
	) {
		return queryEvoSource(input, action, limit, call, needQuery, needId);
	}
	if (input.source === "ncbi" || input.source === "geo")
		return queryNcbiOrGeo(input, action, limit, call, needQuery, needId);
	if (input.source === "uniprot") {
		if (action === "search") {
			const table = tsvToLines(await call(uniprotSearchUrl(needQuery(), limit)), limit);
			return {
				count: table.count,
				lines: [`UniProtKB: showing ${table.lines.length} record(s).`, ...table.lines],
			};
		}
		const accession = needId();
		const table = tsvToLines(await call(uniprotEntryUrl(accession, "tsv")), 1);
		const lines = table.lines.length ? [...table.lines] : [`UniProtKB: no entry ${accession}.`];
		if (input.sequence && table.lines.length)
			lines.push("", (await call(uniprotEntryUrl(accession, "fasta"))).trim());
		return { count: table.count, lines };
	}
	if (input.source === "ensembl") return queryEnsembl(input, action, call, needQuery, needId);
	let raw: string;
	try {
		raw = await call(action === "search" ? enaSearchUrl(needQuery(), limit) : enaFileReportUrl(needId()));
	} catch (error) {
		if (action === "search" && error instanceof Error && /HTTP 400/u.test(error.message))
			throw new Error(
				`${error.message}\nENA search needs ENA portal query syntax over read runs, e.g. tax_tree(9606) AND library_strategy="RNA-Seq", or fetch a study/run accession (PRJNA…/SRR…).`,
			);
		throw error;
	}
	const table = tsvToLines(raw, limit);
	return { count: table.count, lines: [`ENA read runs: ${table.count} row(s).`, ...table.lines] };
}
