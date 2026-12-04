import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BIO_DATABASES_NAMESPACE } from "../contracts.ts";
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
} from "./databases-data.ts";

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
		],
		{ description: "Database: ncbi (E-utilities), geo (GEO DataSets), uniprot, ensembl, ena (ENA/SRA runs)" },
	),
	action: Type.Optional(
		Type.Union([Type.Literal("search"), Type.Literal("fetch")], {
			description: "search by query (default) or fetch one record by id/accession",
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
			"Query public biological databases read-only: NCBI E-utilities (pubmed, gene, nuccore, protein, sra, assembly, taxonomy, bioproject, biosample), GEO DataSets, UniProtKB, Ensembl (gene lookup, sequence, release) and ENA/SRA sequencing runs (with FASTQ URLs and MD5s).",
		promptSnippet: "bio_db({source, action?, query?, id?, db?, species?, sequence?, limit?})",
		parameters: bioDbParams,
		execute: async (_id, input, signal): Promise<AgentToolResult<BioDbDetails>> => {
			const action: BioDbAction = input.action ?? (input.id && !input.query ? "fetch" : "search");
			const limit = input.limit ?? 10;
			const urls: string[] = [];
			const call = async (url: string, ncbi = false): Promise<string> => {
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

			const lines: string[] = [];
			let count: number | undefined;
			const needQuery = () => {
				if (!input.query?.trim()) throw new Error(`${input.source} search needs a query`);
				return input.query.trim();
			};
			const needId = () => {
				const value = (input.id ?? input.query ?? "").trim();
				if (!value) throw new Error(`${input.source} fetch needs an id`);
				return value;
			};

			switch (input.source) {
				case "ncbi":
				case "geo": {
					const db = input.source === "geo" ? "gds" : (input.db ?? "pubmed");
					if (!(NCBI_DATABASES as readonly string[]).includes(db))
						throw new Error(`Unsupported NCBI database "${db}"; use one of ${NCBI_DATABASES.join(", ")}`);
					let ids: string[];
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
					if (ids.length)
						lines.push(...formatNcbiSummary(db, JSON.parse(await call(ncbiSummaryUrl(db, ids), true))));
					if (action === "fetch" && input.sequence && ids[0] && (db === "nuccore" || db === "protein"))
						lines.push("", (await call(ncbiFastaUrl(db, ids[0]), true)).trim());
					break;
				}
				case "uniprot": {
					if (action === "search") {
						const table = tsvToLines(await call(uniprotSearchUrl(needQuery(), limit)), limit);
						count = table.count;
						lines.push(`UniProtKB: showing ${table.lines.length} record(s).`, ...table.lines);
					} else {
						const accession = needId();
						const table = tsvToLines(await call(uniprotEntryUrl(accession, "tsv")), 1);
						count = table.count;
						lines.push(...(table.lines.length ? table.lines : [`UniProtKB: no entry ${accession}.`]));
						if (input.sequence && table.lines.length)
							lines.push("", (await call(uniprotEntryUrl(accession, "fasta"))).trim());
					}
					break;
				}
				case "ensembl": {
					const text =
						action === "search"
							? await call(ensemblSymbolUrl(input.species?.trim() || "homo_sapiens", needQuery()))
							: await call(ensemblIdUrl(needId()));
					const record = text ? (JSON.parse(text) as Record<string, unknown>) : null;
					count = record ? 1 : 0;
					lines.push(record ? ensemblLine(record) : "Ensembl: no matching record.");
					try {
						const info = JSON.parse(await call(ensemblReleaseUrl())) as { releases?: number[] };
						if (info.releases?.length) lines.push(`Ensembl release: ${info.releases.join(", ")}`);
					} catch {
						// Release metadata is optional.
					}
					if (record && input.sequence && typeof record.id === "string")
						lines.push("", (await call(ensemblSequenceUrl(record.id))).trim());
					break;
				}
				case "ena": {
					let raw: string;
					try {
						raw = await call(
							action === "search" ? enaSearchUrl(needQuery(), limit) : enaFileReportUrl(needId()),
						);
					} catch (error) {
						if (action === "search" && error instanceof Error && /HTTP 400/u.test(error.message))
							throw new Error(
								`${error.message}\nENA search needs ENA portal query syntax over read runs, e.g. tax_tree(9606) AND library_strategy="RNA-Seq", or fetch a study/run accession (PRJNA…/SRR…).`,
							);
						throw error;
					}
					const table = tsvToLines(raw, limit);
					count = table.count;
					lines.push(`ENA read runs: ${table.count} row(s).`, ...table.lines);
					break;
				}
			}

			let text = [...lines, "", `Source URL(s): ${urls.join(" ")}`].join("\n");
			const truncated = text.length > MAX_CHARS;
			if (truncated) text = `${text.slice(0, MAX_CHARS)}\n… (truncated; narrow the query or lower limit)`;
			return {
				content: [{ type: "text", text }],
				details: {
					v: 1,
					source: input.source,
					action,
					urls,
					...(count === undefined ? {} : { count }),
					truncated,
				},
			};
		},
	};
}
