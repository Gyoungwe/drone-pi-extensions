/**
 * Controlled workspace orchestrators for `omics_fetch` (`manifest`, `fastq`, `genome`).
 * Zero `@earendil-works/*` imports so `src/lib.ts` can re-export these helpers directly.
 */

import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_GENOME_ANNOTATION_TYPES, datasetsDownloadUrl } from "./databases-evo.js";
import {
	buildNfCoreSamplesheetCsv,
	resolveOmicsSamplesheet,
	type Strandedness,
	selectRunFastqPair,
} from "./omics-manifest.js";
import {
	assertTrustedWorkspace,
	atomicWriteVerified,
	downloadFileWithResume,
	makeTextCaller,
	type OmicsFetchContextLike,
	resolveSafeOutputDir,
	streamBodyToFile,
} from "./omics-workspace-io.js";

export type { OmicsFetchContextLike } from "./omics-workspace-io.js";
export {
	assertTrustedWorkspace,
	atomicWriteVerified,
	downloadFileWithResume,
	hashFile,
	resolveSafeOutputDir,
} from "./omics-workspace-io.js";

export type OmicsFetchMode = "manifest" | "fastq" | "genome";

export interface OmicsFetchDeps {
	fetch?: typeof globalThis.fetch;
	ncbiIntervalMs?: number;
	now?: () => string;
}

export interface DownloadedFastqRecord {
	runAccession: string;
	filename: string;
	path: string;
	url: string;
	bytes: number;
	md5: string;
	expectedMd5?: string;
	resumed: boolean;
	skipped: boolean;
}

export interface OmicsFetchDetails {
	v: 1;
	mode: OmicsFetchMode;
	accession: string;
	resolvedAccession?: string;
	outputDir: string;
	manifestPath?: string;
	samplesheetPath?: string;
	samplesheetCsv?: string;
	runCount?: number;
	downloadedFiles?: DownloadedFastqRecord[];
	zipPath?: string;
	receiptPath?: string;
	sha256?: string;
	bytes?: number;
}

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const GENOME_ACCESSION_RE = /^GC[AF]_\d+(?:\.\d+)?$/iu;
const DEFAULT_MAX_RUNS = 4;

export async function runOmicsManifestFetch(options: {
	accession: string;
	outputDir: string;
	strandedness?: Strandedness;
	mirrorPrefix?: string;
	localPaths?: boolean;
	ctx: OmicsFetchContextLike | undefined;
	deps?: OmicsFetchDeps;
	signal?: AbortSignal;
}): Promise<OmicsFetchDetails> {
	const cwd = assertTrustedWorkspace(options.ctx);
	const safeDir = await resolveSafeOutputDir(cwd, options.outputDir);
	const fetchFn = options.deps?.fetch ?? globalThis.fetch;
	const resolved = await resolveOmicsSamplesheet(options.accession, makeTextCaller(fetchFn, options.signal), {
		strandedness: options.strandedness,
		mirrorPrefix: options.mirrorPrefix,
	});
	const samplesheetCsv = options.localPaths
		? buildNfCoreSamplesheetCsv(resolved.runs, {
				strandedness: options.strandedness,
				resolveFastqPath: (_run, file) => `fastq/${file.filename}`,
			})
		: resolved.samplesheetCsv;
	const manifestPath = join(safeDir, "ena-runs.json");
	const samplesheetPath = join(safeDir, "samplesheet.csv");
	await atomicWriteVerified(manifestPath, `${JSON.stringify(resolved, null, 2)}\n`);
	await atomicWriteVerified(samplesheetPath, samplesheetCsv);
	return {
		v: 1,
		mode: "manifest",
		accession: resolved.inputAccession,
		resolvedAccession: resolved.resolvedAccession,
		outputDir: safeDir,
		manifestPath,
		samplesheetPath,
		samplesheetCsv,
		runCount: resolved.runs.length,
	};
}

export async function runOmicsFastqFetch(options: {
	accession: string;
	outputDir: string;
	runAccessions?: string[];
	maxRuns?: number;
	strandedness?: Strandedness;
	mirrorPrefix?: string;
	ctx: OmicsFetchContextLike | undefined;
	deps?: OmicsFetchDeps;
	signal?: AbortSignal;
}): Promise<OmicsFetchDetails> {
	const cwd = assertTrustedWorkspace(options.ctx);
	const safeDir = await resolveSafeOutputDir(cwd, options.outputDir);
	const fastqDir = await resolveSafeOutputDir(safeDir, "fastq");
	const fetchFn = options.deps?.fetch ?? globalThis.fetch;
	const resolved = await resolveOmicsSamplesheet(options.accession, makeTextCaller(fetchFn, options.signal), {
		strandedness: options.strandedness,
		mirrorPrefix: options.mirrorPrefix,
	});
	const filterSet = options.runAccessions?.length
		? new Set(options.runAccessions.map((r) => r.trim().toUpperCase()))
		: null;
	const filtered = filterSet
		? resolved.runs.filter((run) => filterSet.has(run.runAccession.toUpperCase()))
		: resolved.runs;
	if (!filtered.length) throw new Error(`No matching ENA runs found for ${options.accession}`);
	const selectedRuns = filtered.slice(0, Math.max(1, options.maxRuns ?? DEFAULT_MAX_RUNS));
	const downloadedFiles: DownloadedFastqRecord[] = [];
	for (const run of selectedRuns) {
		const { r1, r2 } = selectRunFastqPair(run);
		for (const file of [r1, r2].filter((f): f is NonNullable<typeof f> => Boolean(f))) {
			const targetPath = join(fastqDir, file.filename);
			const result = await downloadFileWithResume({
				url: file.url,
				targetPath,
				expectedMd5: file.md5,
				fetchFn,
				signal: options.signal,
			});
			downloadedFiles.push({
				runAccession: run.runAccession,
				filename: file.filename,
				path: targetPath,
				url: file.url,
				bytes: result.bytes,
				md5: result.md5,
				expectedMd5: file.md5,
				resumed: result.resumed,
				skipped: result.skipped,
			});
		}
	}
	const samplesheetCsv = buildNfCoreSamplesheetCsv(selectedRuns, {
		strandedness: options.strandedness,
		resolveFastqPath: (_run, file) => `fastq/${file.filename}`,
	});
	const manifestPath = join(safeDir, "ena-runs.json");
	const samplesheetPath = join(safeDir, "samplesheet.csv");
	await atomicWriteVerified(
		manifestPath,
		`${JSON.stringify({ ...resolved, runs: selectedRuns, downloadedFiles }, null, 2)}\n`,
	);
	await atomicWriteVerified(samplesheetPath, samplesheetCsv);
	return {
		v: 1,
		mode: "fastq",
		accession: resolved.inputAccession,
		resolvedAccession: resolved.resolvedAccession,
		outputDir: safeDir,
		manifestPath,
		samplesheetPath,
		samplesheetCsv,
		runCount: selectedRuns.length,
		downloadedFiles,
	};
}

export async function runOmicsGenomeFetch(options: {
	accession: string;
	outputDir: string;
	includeAnnotationTypes?: string[];
	ctx: OmicsFetchContextLike | undefined;
	deps?: OmicsFetchDeps;
	signal?: AbortSignal;
}): Promise<OmicsFetchDetails> {
	const accession = options.accession.trim();
	if (!GENOME_ACCESSION_RE.test(accession)) {
		throw new Error(`Invalid genome accession "${accession}": expected GCF_... or GCA_...`);
	}
	const cwd = assertTrustedWorkspace(options.ctx);
	const safeDir = await resolveSafeOutputDir(cwd, options.outputDir);
	const fetchFn = options.deps?.fetch ?? globalThis.fetch;
	const types = options.includeAnnotationTypes?.length
		? options.includeAnnotationTypes
		: [...DEFAULT_GENOME_ANNOTATION_TYPES];
	const url = datasetsDownloadUrl(accession, types);
	// NCBI Datasets v2 returns HTTP 405 on HEAD; always issue GET directly.
	const res = await fetchFn(url, {
		method: "GET",
		headers: { "user-agent": "pi-lab-tools", accept: "application/zip" },
		redirect: "follow",
		signal: options.signal,
	});
	if (res.status < 200 || res.status >= 300) {
		throw new Error(`NCBI Datasets download failed for ${accession}: HTTP ${res.status}`);
	}
	const zipPath = join(safeDir, "ncbi_dataset.zip");
	const partPath = `${zipPath}.part`;
	let streamed: { bytes: number; digest?: string; head: Buffer };
	try {
		streamed = await streamBodyToFile(res.body, partPath, "w", "sha256");
		if (streamed.head.byteLength < 4 || !streamed.head.subarray(0, 4).equals(ZIP_MAGIC)) {
			throw new Error(`Invalid ZIP archive for ${accession}: missing PK\\x03\\x04 header`);
		}
		await rename(partPath, zipPath);
	} catch (error) {
		await rm(partPath, { force: true }).catch(() => undefined);
		throw error;
	}
	const digest = streamed.digest ?? "";
	const receiptPath = join(safeDir, "dataset-receipt.json");
	const receipt = {
		v: 1,
		accession,
		url,
		zipPath,
		bytes: streamed.bytes,
		sha256: digest,
		includeAnnotationTypes: types,
		downloadedAt: (options.deps?.now ?? (() => new Date().toISOString()))(),
	};
	await atomicWriteVerified(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
	return {
		v: 1,
		mode: "genome",
		accession,
		outputDir: safeDir,
		zipPath,
		receiptPath,
		sha256: digest,
		bytes: streamed.bytes,
	};
}
