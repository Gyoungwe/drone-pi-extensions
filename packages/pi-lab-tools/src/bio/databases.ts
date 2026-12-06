import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { BIO_DATABASES_NAMESPACE } from "../contracts.js";
import {
	type BioDbAction,
	type BioDbDetails,
	type BioDbFetch,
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

const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_CHARS = 20_000;
const NCBI_INTERVAL_MS = 350;

const bioDbParams = Type.Object({
	source: Type.Union(
		[
			Type.Literal("ncbi"),
			Type.Literal("geo"),
			Type.Literal("uniprot"),
			Type.Literal("ensembl"),
			Type.Literal("ena"),
			Type.Literal("datasets"),
			Type.Literal("taxonomy"),
			Type.Literal("gbif"),
			Type.Literal("bold"),
		],
		{
			description:
				"Database: ncbi, geo, uniprot, ensembl, ena, datasets (NCBI Datasets v2 genomes), taxonomy (NCBI Taxonomy v2), gbif (GBIF Species v1), bold (BOLD v5 barcodes)",
		},
	),
	action: Type.Optional(
		Type.Union([Type.Literal("search"), Type.Literal("fetch"), Type.Literal("samplesheet")], {
			description:
				"search by query (default), fetch one record by id/accession, or samplesheet (ena/geo -> nf-core/rnaseq CSV preview)",
		}),
	),
	query: Type.Optional(
		Type.String({
			maxLength: 1000,
			description:
				'search: NCBI Entrez term, UniProt query, Ensembl gene symbol, or ENA query (e.g. tax_tree(9606) AND library_strategy="RNA-Seq")',
		}),
	),
	id: Type.Optional(
		Type.String({
			maxLength: 200,
			description:
				"fetch: accession or id (NCBI uid/accession, UniProt accession, Ensembl stable id, ENA/SRA study/run)",
		}),
	),
	db: Type.Optional(Type.String({ description: `ncbi only: ${NCBI_DATABASES.join(", ")} (default pubmed)` })),
	species: Type.Optional(
		Type.String({ maxLength: 100, description: "ensembl search only: species name, default homo_sapiens" }),
	),
	sequence: Type.Optional(
		Type.Boolean({
			description: "fetch: also return the FASTA sequence (nuccore/protein, uniprot, ensembl)",
		}),
	),
	limit: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 50, description: "search: max records (default 10)" }),
	),
});

async function defaultFetch(url: string, signal?: AbortSignal): Promise<{ status: number; text: string }> {
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const response = await fetch(url, {
		headers: { "user-agent": "pi-lab-tools", accept: "application/json, text/plain, */*" },
		redirect: "follow",
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	if (reader) {
		while (size < MAX_BYTES) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			size += value.byteLength;
		}
		await reader.cancel().catch(() => undefined);
	}
	return { status: response.status, text: Buffer.concat(chunks).toString("utf8").slice(0, MAX_BYTES) };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

export interface BioDbToolOptions {
	fetch?: BioDbFetch;
	ncbiIntervalMs?: number;
}

type BioDbCaller = (url: string, ncbi?: boolean) => Promise<string>;
type BioDbInput = Parameters<ToolDefinition<typeof bioDbParams, BioDbDetails>["execute"]>[1];

async function queryNcbiOrGeo(
	input: BioDbInput,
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

interface BioQueryResult {
	lines: string[];
	count?: number;
	resolvedAccession?: string;
	runs?: EnaRunRecord[];
	samplesheetCsv?: string;
}

async function queryEvoSource(
	input: BioDbInput,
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
	input: BioDbInput,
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
	input: BioDbInput,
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

async function queryBioSource(
	input: BioDbInput,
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

export function makeBioDatabaseTool(
	options: BioDbToolOptions = {},
): ToolDefinition<typeof bioDbParams, BioDbDetails> {
	const get = options.fetch ?? defaultFetch;
	const ncbiInterval = options.ncbiIntervalMs ?? NCBI_INTERVAL_MS;
	let ncbiChain: Promise<unknown> = Promise.resolve();

	return {
		name: "bio_db",
		label: "Biological databases",
		namespace: BIO_DATABASES_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
		description:
			"Query public biological databases read-only: NCBI E-utilities, GEO DataSets, UniProtKB, Ensembl, ENA/SRA runs (plus nf-core samplesheet preview via action:'samplesheet'), NCBI Datasets v2 genomes, NCBI Taxonomy v2, GBIF Species v1, and BOLD v5 DNA barcodes.",
		promptSnippet: "bio_db({source, action?, query?, id?, db?, species?, sequence?, limit?})",
		parameters: bioDbParams,
		execute: async (_id, input, signal): Promise<AgentToolResult<BioDbDetails>> => {
			const action: BioDbAction = input.action ?? (input.id && !input.query ? "fetch" : "search");
			const urls: string[] = [];
			const call: BioDbCaller = async (url, ncbi = false) => {
				urls.push(url);
				const run = async () => {
					const response = await get(url, signal);
					if (response.status === 404) return "";
					if (response.status < 200 || response.status >= 300)
						throw new Error(
							`${new URL(url).host} returned HTTP ${response.status}: ${response.text.slice(0, 200)}`,
						);
					return response.text;
				};
				if (!ncbi) return run();
				const next = ncbiChain.then(async () => {
					try {
						return await run();
					} finally {
						await sleep(ncbiInterval, signal);
					}
				});
				ncbiChain = next.catch(() => undefined);
				return next;
			};
			const result = await queryBioSource(input, action, input.limit ?? 10, call);
			let text = [...result.lines, "", `Source URL(s): ${urls.join(" ")}`].join("\n");
			const truncated = text.length > MAX_CHARS;
			if (truncated) text = `${text.slice(0, MAX_CHARS)}\n… (truncated; narrow the query or lower limit)`;
			return {
				content: [{ type: "text", text }],
				details: {
					v: 1,
					source: input.source,
					action,
					urls,
					...(result.count === undefined ? {} : { count: result.count }),
					...(result.resolvedAccession === undefined ? {} : { resolvedAccession: result.resolvedAccession }),
					...(result.runs === undefined ? {} : { runs: result.runs }),
					...(result.samplesheetCsv === undefined ? {} : { samplesheetCsv: result.samplesheetCsv }),
					truncated,
				},
			};
		},
	};
}
