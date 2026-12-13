import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { BIO_DATABASES_NAMESPACE } from "../contracts.js";
import { type BioDbAction, type BioDbDetails, type BioDbFetch, NCBI_DATABASES } from "./databases-data.js";
import { type BioDbCaller, queryBioSource } from "./databases-queries.js";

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
			"Query public biological databases read-only: NCBI E-utilities, GEO DataSets, UniProtKB, Ensembl, ENA/SRA runs (plus nf-core samplesheet preview via action:'samplesheet'), NCBI Datasets v2 genomes, NCBI Taxonomy v2, GBIF Species v1, and BOLD v5 DNA barcodes.（检索NCBI/GEO/UniProt公共生信数据库）",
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
