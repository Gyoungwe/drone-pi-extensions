import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createServer, type Server } from "node:http";
import type { RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { makeOmicsFetchTool } from "../src/bio/omics-fetch.js";
import { assertSafeOmicsUrl } from "../src/bio/omics-fetch-io.js";
import { fetchOmicsGuarded } from "../src/bio/omics-url-guard.js";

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

const md5Hex = (buf: Buffer) => createHash("md5").update(buf).digest("hex");
const makeTrustedCtx = (cwd: string) => ({ cwd, isProjectTrusted: () => true }) as never;
const allowLoopbackTestUrl = async (rawUrl: string) => new URL(rawUrl);
const deterministicGuard = async (rawUrl: string) => {
	const parsed = new URL(rawUrl);
	if (parsed.hostname === "www.ebi.ac.uk" || parsed.hostname === "api.ncbi.nlm.nih.gov") return parsed;
	return assertSafeOmicsUrl(rawUrl);
};

async function startCustomRangeServer(
	files: Record<string, Buffer>,
	mode: "ignore-range" | "bad-content-range" | "normal",
) {
	const rangeHeadersSeen: string[] = [];
	const server = createServer((req, res) => {
		const payload = files[req.url ?? ""];
		if (!payload) {
			res.writeHead(404).end();
			return;
		}
		const range = req.headers.range;
		if (range?.startsWith("bytes=")) {
			rangeHeadersSeen.push(range);
			if (mode !== "ignore-range") {
				const start = Number(range.slice("bytes=".length).split("-")[0]);
				const slice = payload.subarray(start);
				const reportedStart = mode === "bad-content-range" ? 0 : start;
				res.writeHead(206, {
					"content-length": String(slice.byteLength),
					"content-range": `bytes ${reportedStart}-${payload.byteLength - 1}/${payload.byteLength}`,
				});
				res.end(slice);
				return;
			}
		}
		res.writeHead(200, { "content-length": String(payload.byteLength) });
		res.end(payload);
	});
	servers.push(server);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	return { mirrorPrefix: `http://127.0.0.1:${port}`, rangeHeadersSeen };
}

function makeEnaPassthroughFetch(rows: unknown[]): typeof globalThis.fetch {
	return async (input, init) => {
		if (String(input).includes("ena/portal/api/filereport")) {
			return new Response(JSON.stringify(rows), { status: 200 });
		}
		return globalThis.fetch(input, init);
	};
}

describe("omics_fetch Range 200 fallback and Content-Range verification", () => {
	it("resets .part from byte 0 when server ignores Range and returns 200 OK, and rejects bad Content-Range", async () => {
		const workDir = await makeTempDir("omics-range-200-");
		const fq1Bytes = Buffer.from("@r1\nACGTACGTACGT\n+\nIIIIIIIIIIII\n");
		const { mirrorPrefix, rangeHeadersSeen } = await startCustomRangeServer(
			{ "/vol1/SRR1_1.fastq.gz": fq1Bytes },
			"ignore-range",
		);
		const fastqDir = join(workDir, "run-200", "fastq");
		await mkdir(fastqDir, { recursive: true });
		await writeFile(join(fastqDir, "SRR1_1.fastq.gz.part"), fq1Bytes.subarray(0, 8));

		const tool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: makeEnaPassthroughFetch([
				{
					run_accession: "SRR1",
					sample_accession: "SAMN1",
					sample_alias: "Sample One",
					library_layout: "SINGLE",
					fastq_ftp: "ftp.sra.ebi.ac.uk/vol1/SRR1_1.fastq.gz",
					fastq_md5: md5Hex(fq1Bytes),
				},
			]),
		});
		const res = await tool.execute(
			"fq-200",
			{ mode: "fastq", accession: "SRR1", outputDir: "run-200", mirrorPrefix },
			undefined,
			undefined,
			makeTrustedCtx(workDir),
		);
		expect(rangeHeadersSeen).toEqual(["bytes=8-"]);
		expect(res.details.downloadedFiles?.[0]?.resumed).toBe(false);
		expect(await readFile(join(fastqDir, "SRR1_1.fastq.gz"))).toEqual(fq1Bytes);

		const badRangeSrv = await startCustomRangeServer(
			{ "/vol1/SRR1_1.fastq.gz": fq1Bytes },
			"bad-content-range",
		);
		const badFastqDir = join(workDir, "run-bad-cr", "fastq");
		await mkdir(badFastqDir, { recursive: true });
		await writeFile(join(badFastqDir, "SRR1_1.fastq.gz.part"), fq1Bytes.subarray(0, 8));
		await expect(
			tool.execute(
				"fq-bad-cr",
				{ mode: "fastq", accession: "SRR1", outputDir: "run-bad-cr", mirrorPrefix: badRangeSrv.mirrorPrefix },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/Unexpected Content-Range/u);
	});
});

describe("omics_fetch streaming byte cap", () => {
	it("aborts cleanly when download exceeds maxDownloadBytes", async () => {
		const workDir = await makeTempDir("omics-cap-");
		const bigBytes = Buffer.alloc(2048, 0x41);
		const { mirrorPrefix } = await startCustomRangeServer({ "/vol1/SRR1_1.fastq.gz": bigBytes }, "normal");
		const tool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			maxDownloadBytes: 512,
			fetch: makeEnaPassthroughFetch([
				{
					run_accession: "SRR1",
					sample_accession: "SAMN1",
					sample_alias: "Sample One",
					library_layout: "SINGLE",
					fastq_ftp: "ftp.sra.ebi.ac.uk/vol1/SRR1_1.fastq.gz",
					fastq_md5: md5Hex(bigBytes),
				},
			]),
		});
		await expect(
			tool.execute(
				"fq-cap",
				{ mode: "fastq", accession: "SRR1", outputDir: "run-cap", mirrorPrefix },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/exceeded maximum limit/u);
		await expect(stat(join(workDir, "run-cap", "fastq", "SRR1_1.fastq.gz"))).rejects.toThrow();
	});
});

describe("omics_fetch SSRF, redirect, filename, and symlink guards", () => {
	it("blocks non-HTTPS and private mirror prefixes before fetching", async () => {
		const workDir = await makeTempDir("omics-ssrf-");
		let fetchCalled = false;
		const ssrfTool = makeOmicsFetchTool({
			fetch: async () => {
				fetchCalled = true;
				return new Response("[]", { status: 200 });
			},
		});
		await expect(
			ssrfTool.execute(
				"ssrf-1",
				{ mode: "fastq", accession: "SRR1", outputDir: "out", mirrorPrefix: "http://127.0.0.1:8080" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/only https:\/\/ is allowed/u);
		await expect(
			ssrfTool.execute(
				"ssrf-2",
				{ mode: "fastq", accession: "SRR1", outputDir: "out", mirrorPrefix: "https://169.254.169.254" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/private address 169\.254\.169\.254/u);
		expect(fetchCalled).toBe(false);
	});

	it("blocks disallowed FASTQ hosts and 302 redirects to loopback", async () => {
		const workDir = await makeTempDir("omics-redir-");
		const badHostTool = makeOmicsFetchTool({
			assertUrl: deterministicGuard,
			fetch: async (input) => {
				if (String(input).includes("ena/portal/api/filereport")) {
					return new Response(
						JSON.stringify([
							{
								run_accession: "SRR1",
								sample_accession: "SAMN1",
								library_layout: "SINGLE",
								fastq_ftp: "evil.example/vol1/SRR1_1.fastq.gz",
							},
						]),
						{ status: 200 },
					);
				}
				throw new Error("should not fetch disallowed host");
			},
		});
		await expect(
			badHostTool.execute(
				"ssrf-3",
				{ mode: "fastq", accession: "SRR1", outputDir: "out-host" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/not in allowed omics domains/u);

		const redirectTool = makeOmicsFetchTool({
			assertUrl: deterministicGuard,
			fetch: async () =>
				new Response("", { status: 302, headers: { location: "https://127.0.0.1:9222/secret" } }),
		});
		await expect(
			redirectTool.execute(
				"ssrf-4",
				{ mode: "genome", accession: "GCF_000001405.40", outputDir: "out-redir" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/private address 127\.0\.0\.1/u);
	});
});

describe("omics_fetch filename and symlink file guards", () => {
	it("blocks malformed FASTQ filenames, dangling symlinks, and pre-existing symlink .part targets", async () => {
		const workDir = await makeTempDir("omics-sym-");
		const outsideDir = await makeTempDir("omics-sym-out-");
		const secretFile = join(outsideDir, "secret.txt");
		await writeFile(secretFile, "untouched");

		await symlink(join(outsideDir, "nonexistent-target"), join(workDir, "dangling-link"));
		const manifestTool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: async () => new Response("[]", { status: 200 }),
		});
		await expect(
			manifestTool.execute(
				"sec-dangle",
				{ mode: "manifest", accession: "PRJNA1", outputDir: "dangling-link/nested" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/outside trusted workspace via symlink/u);

		const badNameTool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: async () =>
				new Response(
					JSON.stringify([
						{
							run_accession: "SRR1",
							sample_accession: "SAMN1",
							library_layout: "SINGLE",
							fastq_ftp: "ftp.sra.ebi.ac.uk/vol1/SRR1,evil.fastq.gz",
						},
					]),
					{ status: 200 },
				),
		});
		await expect(
			badNameTool.execute(
				"ssrf-5",
				{ mode: "manifest", accession: "SRR1", outputDir: "out-name" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/Invalid FASTQ filename/u);

		const partDir = join(workDir, "out-sym");
		await mkdir(partDir, { recursive: true });
		await symlink(secretFile, join(partDir, "ncbi_dataset.zip.part"));
		const symZipTool = makeOmicsFetchTool({
			assertUrl: allowLoopbackTestUrl,
			fetch: async () =>
				new Response(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("overwrite")]), {
					status: 200,
				}),
		});
		await expect(
			symZipTool.execute(
				"ssrf-6",
				{ mode: "genome", accession: "GCF_000001405.40", outputDir: "out-sym" },
				undefined,
				undefined,
				makeTrustedCtx(workDir),
			),
		).rejects.toThrow(/Refusing to read or write symlink path/u);
		expect(await readFile(secretFile, "utf8")).toBe("untouched");
	});
});

describe("omics_fetch DNS rebinding TOCTOU pinning", () => {
	it("pins resolved public IP on HTTPS requests to prevent DNS rebinding TOCTOU", async () => {
		let lookupCalls = 0;
		const lookupImpl = async () => {
			lookupCalls += 1;
			return lookupCalls === 1
				? [{ address: "93.184.216.34", family: 4 }]
				: [{ address: "127.0.0.1", family: 4 }];
		};
		let pinnedSeen: string | undefined;
		const requestImpl = ((opts: RequestOptions, cb: (res: IncomingMessage) => void) => {
			const customLookup = opts.lookup as
				| ((h: string, o: unknown, done: (e: Error | null, addr: string, fam: number) => void) => void)
				| undefined;
			customLookup?.("www.ebi.ac.uk", {}, (_err, addr) => {
				pinnedSeen = addr;
			});
			const req = new PassThrough() as unknown as ReturnType<typeof import("node:https").request>;
			req.destroy = (() => req) as typeof req.destroy;
			queueMicrotask(() => {
				const res = new PassThrough() as unknown as IncomingMessage;
				res.statusCode = 200;
				res.headers = { "content-type": "text/plain" };
				cb(res);
				res.end("pinned-ok");
			});
			return req;
		}) as unknown as typeof import("node:https").request;

		const res = await fetchOmicsGuarded({
			url: "https://www.ebi.ac.uk/ena/portal/api/filereport?accession=SRR1",
			headers: { accept: "text/plain" },
			fetchFn: globalThis.fetch,
			lookupImpl,
			requestImpl,
		});
		expect(await res.text()).toBe("pinned-ok");
		expect(lookupCalls).toBe(1);
		expect(pinnedSeen).toBe("93.184.216.34");
	});
});
