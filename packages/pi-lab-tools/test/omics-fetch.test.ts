import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeOmicsFetchTool } from "../src/bio/omics-fetch.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (servers.length) {
		const srv = servers.pop();
		if (srv) await new Promise<void>((r) => srv.close(() => r()));
	}
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function md5Hex(buf: Buffer): string {
	return createHash("md5").update(buf).digest("hex");
}

function sha256Hex(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function makeTrustedCtx(cwd: string) {
	return { cwd, isProjectTrusted: () => true } as never;
}

const allowLoopbackTestUrl = async (rawUrl: string) => new URL(rawUrl);

async function startRangeServer(files: Record<string, Buffer>) {
	const rangeHeadersSeen: string[] = [];
	const fileRequestCounts = new Map<string, number>();
	const server = createServer((req, res) => {
		const url = req.url ?? "";
		fileRequestCounts.set(url, (fileRequestCounts.get(url) ?? 0) + 1);
		const payload = files[url];
		if (!payload) {
			res.writeHead(404);
			res.end();
			return;
		}
		const range = req.headers.range;
		if (range?.startsWith("bytes=")) {
			rangeHeadersSeen.push(range);
			const start = Number(range.slice("bytes=".length).split("-")[0]);
			const slice = payload.subarray(start);
			res.writeHead(206, {
				"content-length": String(slice.byteLength),
				"content-range": `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
			});
			res.end(slice);
			return;
		}
		res.writeHead(200, { "content-length": String(payload.byteLength) });
		res.end(payload);
	});
	servers.push(server);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	return { mirrorPrefix: `http://127.0.0.1:${port}`, rangeHeadersSeen, fileRequestCounts };
}

function makeEnaPassthroughFetch(rows: unknown[]): typeof globalThis.fetch {
	return async (input, init) => {
		if (String(input).includes("ena/portal/api/filereport")) {
			return new Response(JSON.stringify(rows), { status: 200 });
		}
		return globalThis.fetch(input, init);
	};
}

describe("omics_fetch FASTQ resume & MD5", () => {
	it("supports HTTP Range resume and MD5 skip for FASTQ downloads", async () => {
		const workDir = await makeTempDir("omics-fastq-");
		const fq1Bytes = Buffer.from("@r1\nACGTACGTACGT\n+\nIIIIIIIIIIII\n");
		const fq2Bytes = Buffer.from("@r2\nTGCATGCATGCA\n+\nIIIIIIIIIIII\n");
		const { mirrorPrefix, rangeHeadersSeen, fileRequestCounts } = await startRangeServer({
			"/vol1/SRR1_1.fastq.gz": fq1Bytes,
			"/vol1/SRR1_2.fastq.gz": fq2Bytes,
		});
		const fastqDir = join(workDir, "run1", "fastq");
		await mkdir(fastqDir, { recursive: true });
		await writeFile(join(fastqDir, "SRR1_1.fastq.gz.part"), fq1Bytes.subarray(0, 8));
		await writeFile(join(fastqDir, "SRR1_2.fastq.gz"), fq2Bytes);

		const okTool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: makeEnaPassthroughFetch([
				{
					run_accession: "SRR1",
					sample_accession: "SAMN1",
					sample_alias: "Sample One",
					library_layout: "PAIRED",
					fastq_ftp: "ftp.sra.ebi.ac.uk/vol1/SRR1_1.fastq.gz;ftp.sra.ebi.ac.uk/vol1/SRR1_2.fastq.gz",
					fastq_md5: `${md5Hex(fq1Bytes)};${md5Hex(fq2Bytes)}`,
				},
			]),
		});
		const ok = await okTool.execute(
			"fq-1",
			{ mode: "fastq", accession: "SRR1", outputDir: "run1", mirrorPrefix },
			undefined,
			undefined,
			makeTrustedCtx(workDir),
		);
		expect(rangeHeadersSeen).toEqual(["bytes=8-"]);
		expect(fileRequestCounts.get("/vol1/SRR1_2.fastq.gz")).toBeUndefined();
		expect(ok.details.downloadedFiles?.map((f) => [f.filename, f.resumed, f.skipped])).toEqual([
			["SRR1_1.fastq.gz", true, false],
			["SRR1_2.fastq.gz", false, true],
		]);
		expect(await readFile(join(fastqDir, "SRR1_1.fastq.gz"))).toEqual(fq1Bytes);
	});

	it("rejects tampered FASTQ MD5 without renaming .part", async () => {
		const workDir = await makeTempDir("omics-fastq-bad-");
		const fq1Bytes = Buffer.from("@r1\nACGTACGTACGT\n+\nIIIIIIIIIIII\n");
		const { mirrorPrefix } = await startRangeServer({ "/vol1/SRR1_1.fastq.gz": fq1Bytes });
		const badTool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: makeEnaPassthroughFetch([
				{
					run_accession: "SRR1",
					sample_accession: "SAMN1",
					sample_alias: "Sample One",
					library_layout: "SINGLE",
					fastq_ftp: "ftp.sra.ebi.ac.uk/vol1/SRR1_1.fastq.gz",
					fastq_md5: "00000000000000000000000000000000",
				},
			]),
		});
		await expect(
			badTool.execute(
				"fq-bad",
				{ mode: "fastq", accession: "SRR1", outputDir: "run-bad", mirrorPrefix },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/MD5 mismatch/u);
		await expect(stat(join(workDir, "run-bad", "fastq", "SRR1_1.fastq.gz"))).rejects.toThrow();
		expect((await stat(join(workDir, "run-bad", "fastq", "SRR1_1.fastq.gz.part"))).isFile()).toBe(true);
	});
});

describe("omics_fetch genome ZIP download", () => {
	it("downloads NCBI Datasets v2 genome ZIP via GET only, verifies PK\\x03\\x04 and SHA-256", async () => {
		const workDir = await makeTempDir("omics-genome-");
		const fakeZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("fake-zip-payload")]);
		const methodsSeen: string[] = [];
		const tool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: async (_input, init) => {
				methodsSeen.push(init?.method ?? "GET");
				if (init?.method === "HEAD") return new Response("Method Not Allowed", { status: 405 });
				return new Response(fakeZip, { status: 200, headers: { "content-type": "application/zip" } });
			},
			now: () => "2026-12-06T00:00:00.000Z",
		});
		const res = await tool.execute(
			"gen-1",
			{ mode: "genome", accession: "GCF_000001405.40", outputDir: "genomes/hg38" },
			undefined,
			undefined,
			makeTrustedCtx(workDir),
		);
		expect(methodsSeen).toEqual(["GET"]);
		expect(res.details.sha256).toBe(sha256Hex(fakeZip));
		expect(res.details.receiptPath).toBeDefined();
		const receipt = JSON.parse(await readFile(String(res.details.receiptPath), "utf8")) as { sha256: string };
		expect(receipt.sha256).toBe(sha256Hex(fakeZip));

		const badZipTool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: async () => new Response(Buffer.from("<html>error</html>"), { status: 200 }),
		});
		await expect(
			badZipTool.execute(
				"gen-bad",
				{ mode: "genome", accession: "GCF_000001405.40", outputDir: "genomes/bad" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/PK\\x03\\x04/u);
	});
});

describe("omics_fetch manifest & security boundaries", () => {
	it("writes manifest + samplesheet.csv and falls back to GDS extrelations SRP", async () => {
		const workDir = await makeTempDir("omics-manifest-");
		const tool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: async (input) => {
				const url = String(input);
				if (url.includes("esearch.fcgi"))
					return new Response(JSON.stringify({ esearchresult: { idlist: ["200099999"] } }), { status: 200 });
				if (url.includes("esummary.fcgi")) {
					return new Response(
						JSON.stringify({
							result: {
								uids: ["200099999"],
								"200099999": { extrelations: [{ relationtype: "SRA", targetobject: "SRP045500" }] },
							},
						}),
						{ status: 200 },
					);
				}
				return new Response(
					JSON.stringify([
						{
							run_accession: "SRR999",
							sample_accession: "SAMN999",
							sample_alias: "Liver A",
							library_layout: "SINGLE",
							fastq_ftp: "ftp.sra.ebi.ac.uk/vol1/SRR999.fastq.gz",
							fastq_md5: "dddddddddddddddddddddddddddddddd",
						},
					]),
					{ status: 200 },
				);
			},
		});
		const res = await tool.execute(
			"man-1",
			{ mode: "manifest", accession: "GSE99999", outputDir: "manifests/gse99999", localPaths: true },
			undefined,
			undefined,
			makeTrustedCtx(workDir),
		);
		expect(res.details.resolvedAccession).toBe("SRP045500");
		expect(await readFile(String(res.details.samplesheetPath), "utf8")).toBe(
			"sample,fastq_1,fastq_2,strandedness\nLiver_A,fastq/SRR999.fastq.gz,,auto\n",
		);
		const manifestJson = JSON.parse(await readFile(String(res.details.manifestPath), "utf8")) as {
			resolvedAccession: string;
		};
		expect(manifestJson.resolvedAccession).toBe("SRP045500");
	});
});

describe("omics_fetch security boundaries", () => {
	it("blocks untrusted workspaces, traversal, external absolute paths, and symlink escapes", async () => {
		const workDir = await makeTempDir("omics-sec-");
		const outsideDir = await makeTempDir("omics-outside-");
		await symlink(outsideDir, join(workDir, "escape-link"));
		const tool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: async () => new Response("[]", { status: 200 }),
		});

		await expect(
			tool.execute(
				"sec-1",
				{ mode: "manifest", accession: "PRJNA1", outputDir: "out" },
				undefined,
				undefined,
				{ cwd: workDir, isProjectTrusted: () => false } as never,
			),
		).rejects.toThrow(/trusted project workspace/u);
		await expect(
			tool.execute(
				"sec-2",
				{ mode: "manifest", accession: "PRJNA1", outputDir: "../outside" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/escapes trusted workspace/u);
		await expect(
			tool.execute(
				"sec-3",
				{ mode: "manifest", accession: "PRJNA1", outputDir: outsideDir },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/escapes trusted workspace/u);
		await expect(
			tool.execute(
				"sec-4",
				{ mode: "manifest", accession: "PRJNA1", outputDir: "escape-link/nested" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/outside trusted workspace via symlink/u);
	});
});
