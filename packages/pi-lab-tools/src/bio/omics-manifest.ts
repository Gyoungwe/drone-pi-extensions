/**
 * Pure GEO / SRA -> ENA run-manifest resolution and nf-core/rnaseq v3.14+ samplesheet.csv
 * generator. Zero filesystem or Pi SDK imports so it is safe in both read-only and full entries.
 */

import { BIO_DB_ENDPOINTS, ncbiSummaryUrl } from "./databases-data.js";

export const ENA_SAMPLESHEET_FIELDS =
	"run_accession,sample_accession,sample_alias,experiment_alias,library_layout,library_strategy,fastq_ftp,fastq_md5,submitted_ftp";

export const STRANDEDNESS_VALUES = ["forward", "reverse", "unstranded", "auto"] as const;
export type Strandedness = (typeof STRANDEDNESS_VALUES)[number];

export interface EnaFastqFile {
	url: string;
	md5?: string;
	filename: string;
	readMate: 1 | 2 | 0;
}

export interface EnaRunRecord {
	runAccession: string;
	sampleAccession: string;
	sampleAlias: string;
	sampleName: string;
	experimentAlias: string;
	libraryLayout: string;
	libraryStrategy: string;
	fastqFiles: EnaFastqFile[];
	submittedUrls: string[];
}

export interface SamplesheetResolution {
	inputAccession: string;
	resolvedAccession: string;
	resolutionPath: string[];
	runs: EnaRunRecord[];
	samplesheetCsv: string;
}

export type TextFetcher = (url: string, ncbi?: boolean) => Promise<string>;

export function isGeoSeriesAccession(accession: string): boolean {
	return /^GSE\d+$/iu.test(accession.trim());
}

export function gdsAccessionSearchUrl(gse: string): string {
	const search = new URLSearchParams({
		db: "gds",
		term: `${gse.trim().toUpperCase()}[ACCN] AND gse[ETYP]`,
		retmode: "json",
	});
	return `${BIO_DB_ENDPOINTS.ncbi}/esearch.fcgi?${search.toString()}`;
}

export function enaSamplesheetFileReportUrl(accession: string): string {
	const search = new URLSearchParams({
		accession: accession.trim(),
		result: "read_run",
		fields: ENA_SAMPLESHEET_FIELDS,
		format: "json",
	});
	return `${BIO_DB_ENDPOINTS.ena}/filereport?${search.toString()}`;
}

export function sanitizeSampleName(raw: string): string {
	const cleaned = raw
		.trim()
		.replaceAll(/[\s,;"']+/gu, "_")
		.replaceAll(/_+/gu, "_")
		.replaceAll(/^_+|_+$/gu, "");
	return cleaned || "sample";
}

export function normalizeEnaFtpUrl(rawUrl: string, mirrorPrefix?: string): string {
	const trimmed = rawUrl.trim();
	let httpsUrl: string;
	if (/^https?:\/\//iu.test(trimmed)) httpsUrl = trimmed;
	else if (/^ftp:\/\//iu.test(trimmed)) httpsUrl = `https://${trimmed.slice("ftp://".length)}`;
	else httpsUrl = `https://${trimmed.replace(/^\/+/u, "")}`;

	if (!mirrorPrefix?.trim()) return httpsUrl;
	const cleanMirror = mirrorPrefix.trim().replace(/\/+$/u, "");
	return httpsUrl.replace(/^https?:\/\/ftp\.sra\.ebi\.ac\.uk/iu, cleanMirror);
}

const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/u;

function safeBasename(urlStr: string): string {
	const withoutQuery = urlStr.split(/[?#]/u)[0] ?? urlStr;
	const base = withoutQuery.split("/").pop() ?? "";
	if (!base || base.includes("..") || !SAFE_FILENAME_RE.test(base)) {
		throw new Error(`Invalid FASTQ filename in ENA URL: ${urlStr}`);
	}
	return base;
}

function assignReadMates(
	urls: string[],
	md5s: string[],
	layout: string,
	mirrorPrefix?: string,
): EnaFastqFile[] {
	const items = urls.map((rawUrl, index) => {
		const url = normalizeEnaFtpUrl(rawUrl, mirrorPrefix);
		const md5 = md5s[index]?.trim() || undefined;
		return { url, md5, filename: safeBasename(url) };
	});
	const upperLayout = layout.toUpperCase();
	if (upperLayout !== "PAIRED") {
		return items.map((item, idx) => ({ ...item, readMate: idx === 0 ? 1 : 0 }));
	}
	const mate1Idx = items.findIndex((i) => /_1\.f(?:ast)?q(?:\.gz)?$/iu.test(i.filename));
	const mate2Idx = items.findIndex((i) => /_2\.f(?:ast)?q(?:\.gz)?$/iu.test(i.filename));
	if (mate1Idx >= 0 && mate2Idx >= 0) {
		return items.map((item, idx) => ({
			...item,
			readMate: idx === mate1Idx ? 1 : idx === mate2Idx ? 2 : 0,
		}));
	}
	return items.map((item, idx) => ({
		...item,
		readMate: idx === 0 ? 1 : idx === 1 ? 2 : 0,
	}));
}

export function extractGdsLinkedAccession(summaryJson: unknown, uid: string): string | undefined {
	const result = (summaryJson as { result?: Record<string, unknown> } | undefined)?.result;
	const doc = (result?.[uid] ?? {}) as Record<string, unknown>;
	if (typeof doc.bioproject === "string" && doc.bioproject.trim()) return doc.bioproject.trim();
	if (Array.isArray(doc.extrelations)) {
		for (const item of doc.extrelations) {
			const rel = item as { relationtype?: unknown; targetobject?: unknown };
			if (
				typeof rel.relationtype === "string" &&
				rel.relationtype.toUpperCase() === "SRA" &&
				typeof rel.targetobject === "string" &&
				rel.targetobject.trim()
			) {
				return rel.targetobject.trim();
			}
		}
	}
	return undefined;
}

export function parseEnaFileReportJson(
	json: unknown,
	options: { mirrorPrefix?: string } = {},
): EnaRunRecord[] {
	if (!Array.isArray(json)) return [];
	return json.map((item) => {
		const row = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
		const str = (key: string) => (typeof row[key] === "string" ? row[key].trim() : "");
		const runAccession = str("run_accession");
		const sampleAccession = str("sample_accession");
		const sampleAlias = str("sample_alias");
		const experimentAlias = str("experiment_alias");
		const libraryLayout = str("library_layout").toUpperCase() || "SINGLE";
		const libraryStrategy = str("library_strategy");
		const rawFastqs = str("fastq_ftp")
			.split(";")
			.map((s) => s.trim())
			.filter(Boolean);
		const rawMd5s = str("fastq_md5")
			.split(";")
			.map((s) => s.trim());
		const submittedUrls = str("submitted_ftp")
			.split(";")
			.map((s) => s.trim())
			.filter(Boolean)
			.map((u) => normalizeEnaFtpUrl(u, options.mirrorPrefix));
		return {
			runAccession,
			sampleAccession,
			sampleAlias,
			sampleName: sanitizeSampleName(sampleAlias || sampleAccession || runAccession),
			experimentAlias,
			libraryLayout,
			libraryStrategy,
			fastqFiles: assignReadMates(rawFastqs, rawMd5s, libraryLayout, options.mirrorPrefix),
			submittedUrls,
		};
	});
}

export function selectRunFastqPair(run: EnaRunRecord): { r1?: EnaFastqFile; r2?: EnaFastqFile } {
	const r1 = run.fastqFiles.find((f) => f.readMate === 1) ?? run.fastqFiles[0];
	const isPaired = run.libraryLayout.toUpperCase() === "PAIRED";
	const r2 = isPaired
		? (run.fastqFiles.find((f) => f.readMate === 2) ??
			(run.fastqFiles.length >= 2 ? run.fastqFiles[1] : undefined))
		: undefined;
	return { r1, r2 };
}

export function buildNfCoreSamplesheetCsv(
	runs: readonly EnaRunRecord[],
	options: {
		strandedness?: Strandedness;
		resolveFastqPath?: (run: EnaRunRecord, file: EnaFastqFile) => string;
	} = {},
): string {
	const strandedness = options.strandedness ?? "auto";
	const rows = ["sample,fastq_1,fastq_2,strandedness"];
	for (const run of runs) {
		const { r1, r2 } = selectRunFastqPair(run);
		if (!r1) continue;
		const fq1 = options.resolveFastqPath ? options.resolveFastqPath(run, r1) : r1.url;
		const fq2 = r2 ? (options.resolveFastqPath ? options.resolveFastqPath(run, r2) : r2.url) : "";
		rows.push(`${run.sampleName},${fq1},${fq2},${strandedness}`);
	}
	return `${rows.join("\n")}\n`;
}

export async function resolveOmicsSamplesheet(
	accession: string,
	call: TextFetcher,
	options: { strandedness?: Strandedness; mirrorPrefix?: string } = {},
): Promise<SamplesheetResolution> {
	const trimmed = accession.trim();
	if (!trimmed) throw new Error("An accession (e.g. GSE…, PRJNA…, SRP…, SRR…) is required");
	const resolutionPath = [trimmed];
	let resolvedAccession = trimmed;
	if (isGeoSeriesAccession(trimmed)) {
		const searchRaw = await call(gdsAccessionSearchUrl(trimmed), true);
		const searchJson = JSON.parse(searchRaw) as { esearchresult?: { idlist?: string[] } };
		const uid = searchJson.esearchresult?.idlist?.[0];
		if (!uid) throw new Error(`GEO series ${trimmed} was not found in NCBI GDS`);
		resolutionPath.push(`GDS:${uid}`);
		const summaryRaw = await call(ncbiSummaryUrl("gds", [uid]), true);
		const linked = extractGdsLinkedAccession(JSON.parse(summaryRaw), uid);
		if (!linked) throw new Error(`GEO series ${trimmed} (GDS ${uid}) has no linked BioProject or SRA study`);
		resolvedAccession = linked;
		resolutionPath.push(linked);
	}
	const reportRaw = await call(enaSamplesheetFileReportUrl(resolvedAccession), false);
	const parsed = reportRaw.trim() ? (JSON.parse(reportRaw) as unknown) : [];
	const runs = parseEnaFileReportJson(parsed, { mirrorPrefix: options.mirrorPrefix });
	const samplesheetCsv = buildNfCoreSamplesheetCsv(runs, { strandedness: options.strandedness });
	return { inputAccession: trimmed, resolvedAccession, resolutionPath, runs, samplesheetCsv };
}
