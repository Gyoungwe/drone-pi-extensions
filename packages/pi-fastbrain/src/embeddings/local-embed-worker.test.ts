import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyEmbeddingRolePrefix,
	assertQuantizedOnnxFile,
	BGE_SMALL_ZH_MANIFEST,
	buildEmbedDownloadUrls,
	collectHostNetworkEnv,
	MULTILINGUAL_E5_SMALL_MANIFEST,
	resolveLocalEmbedManifest,
	validateLocalEmbedModelDir,
	verifyEmbedDownloadTasks,
} from "./local-embed-manifest.js";

const WORKER_MODULE_URL = new URL("../../resources/embed-worker/local-embed-worker.mjs", import.meta.url);

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-fastbrain-embed-"));
	tempDirs.push(dir);
	return dir;
}

describe("local-embed-manifest", () => {
	it("resolves __local__ and aliases to multilingual-e5-small and supports bge-small-zh-v1.5 slot", () => {
		expect(resolveLocalEmbedManifest("__local__")).toBe(MULTILINGUAL_E5_SMALL_MANIFEST);
		expect(resolveLocalEmbedManifest("local:multilingual-e5-small")).toBe(MULTILINGUAL_E5_SMALL_MANIFEST);
		expect(resolveLocalEmbedManifest("Xenova/multilingual-e5-small").dimension).toBe(384);
		expect(resolveLocalEmbedManifest("bge-small-zh-v1.5")).toBe(BGE_SMALL_ZH_MANIFEST);
		expect(() => resolveLocalEmbedManifest("unknown/model")).toThrow(/Unsupported local embedding model/);
	});

	it("strictly locks q8 quantized ONNX files and rejects fp32 model.onnx and path traversal", () => {
		expect(assertQuantizedOnnxFile("onnx/model_quantized.onnx")).toBe("onnx/model_quantized.onnx");
		expect(assertQuantizedOnnxFile("onnx/model_q8.onnx")).toBe("onnx/model_q8.onnx");
		expect(() => assertQuantizedOnnxFile("onnx/model.onnx")).toThrow(/q8 quantized/);
		expect(() => assertQuantizedOnnxFile("model_fp16.onnx")).toThrow(/q8 quantized/);
		expect(() => assertQuantizedOnnxFile("../../evil_q8.onnx")).toThrow(/traversal/i);
		expect(() => assertQuantizedOnnxFile("/tmp/evil_q8.onnx")).toThrow(/absolute/i);
		expect(() => buildEmbedDownloadUrls("../../other/repo/model_q8.onnx")).toThrow(/traversal/i);
	});

	it("applies E5 query/passage prefixes idempotently across case and whitespace variants", () => {
		expect(applyEmbeddingRolePrefix("血管瘤消退机制", "query")).toBe("query: 血管瘤消退机制");
		expect(applyEmbeddingRolePrefix("query: 血管瘤消退机制", "query")).toBe("query: 血管瘤消退机制");
		expect(applyEmbeddingRolePrefix("  QUERY: 血管瘤消退机制", "query")).toBe("query: 血管瘤消退机制");
		expect(applyEmbeddingRolePrefix("query:血管瘤消退机制", "query")).toBe("query: 血管瘤消退机制");
		expect(applyEmbeddingRolePrefix("IH involution pathways", "passage")).toBe(
			"passage: IH involution pathways",
		);
		expect(applyEmbeddingRolePrefix("passage: IH involution pathways", "passage")).toBe(
			"passage: IH involution pathways",
		);
		expect(applyEmbeddingRolePrefix("  PASSAGE: IH involution pathways", "passage")).toBe(
			"passage: IH involution pathways",
		);
	});

	it("builds Hugging Face -> hf-mirror.com fallback URLs and extracts host proxy/CA env", () => {
		const rev = MULTILINGUAL_E5_SMALL_MANIFEST.pinnedRev;
		const urls = buildEmbedDownloadUrls("onnx/model_quantized.onnx");
		expect(urls).toEqual([
			`https://huggingface.co/Xenova/multilingual-e5-small/resolve/${rev}/onnx/model_quantized.onnx`,
			`https://hf-mirror.com/Xenova/multilingual-e5-small/resolve/${rev}/onnx/model_quantized.onnx`,
		]);
		const env = collectHostNetworkEnv({
			HTTPS_PROXY: "http://127.0.0.1:7890",
			NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
			HF_MIRROR: "https://hf-mirror.com",
			SECRET_API_KEY: "must-not-leak",
		});
		expect(env).toEqual({
			HTTPS_PROXY: "http://127.0.0.1:7890",
			NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
			HF_MIRROR: "https://hf-mirror.com",
		});
	});

	it("validates model directory for locked q8 files", async () => {
		const dir = await makeTempDir();
		expect(await validateLocalEmbedModelDir(dir)).toEqual({
			ok: false,
			missing: ["onnx/model_quantized.onnx", "tokenizer.json", "config.json"],
		});
		await mkdir(join(dir, "onnx"), { recursive: true });
		await writeFile(join(dir, "onnx", "model_quantized.onnx"), "fake-q8");
		await writeFile(join(dir, "tokenizer.json"), "{}");
		await writeFile(join(dir, "config.json"), "{}");
		const ok = await validateLocalEmbedModelDir(dir);
		expect(ok.ok).toBe(true);
	});
});

describe("local-embed-manifest security fail-closed checks", () => {
	it("pins built-in manifests to 40-char HF commit SHAs with valid 64-char SHA-256 and positive bytes", () => {
		for (const manifest of [MULTILINGUAL_E5_SMALL_MANIFEST, BGE_SMALL_ZH_MANIFEST]) {
			expect(manifest.pinnedRev).toMatch(/^[0-9a-f]{40}$/);
			expect(manifest.files.length).toBeGreaterThanOrEqual(3);
			for (const file of manifest.files) {
				expect(file.bytes).toBeGreaterThan(0);
				expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
			}
		}
	});

	it("fails closed on missing/invalid SHA-256 and rejects symlink escape out of modelDir", async () => {
		const dir = await makeTempDir();
		const outside = await makeTempDir();
		const outsideFile = join(outside, "secret.onnx");
		await writeFile(outsideFile, "outside-secret");
		await expect(
			verifyEmbedDownloadTasks(
				[
					{
						stage: "downloading-model",
						label: "onnx/model_quantized.onnx",
						urls: [],
						destPath: outsideFile,
						expectedBytes: 14,
						expectedSha256: "",
					},
				],
				0,
				async () => undefined,
			),
		).rejects.toThrow(/Missing or invalid expected SHA-256/i);

		await mkdir(join(dir, "onnx"), { recursive: true });
		await symlink(outsideFile, join(dir, "onnx", "model_quantized.onnx"));
		await writeFile(join(dir, "tokenizer.json"), "{}");
		await writeFile(join(dir, "config.json"), "{}");
		await expect(validateLocalEmbedModelDir(dir)).rejects.toThrow(/symlink escapes/i);
	});
});

function makeFakeEmbedOrt() {
	let capturedPath = "";
	let capturedOpts: Record<string, unknown> | undefined;
	let released = false;

	class FakeTensor {
		constructor(
			readonly type: string,
			readonly data: unknown,
			readonly dims: number[],
		) {}
	}
	class FakeTokenizer {
		token_to_id() {
			return 1;
		}
		encode(text: string) {
			return { ids: text.length > 5 ? [0, 10, 20, 2] : [0, 10, 2] };
		}
	}
	const fakeOrt = {
		Tensor: FakeTensor,
		InferenceSession: {
			create: async (modelPath: string, opts: Record<string, unknown>) => {
				capturedPath = modelPath;
				capturedOpts = opts;
				return {
					inputNames: ["input_ids", "attention_mask"],
					run: async (feeds: { input_ids: { dims: number[] } }) => {
						const [batch, seq] = feeds.input_ids.dims;
						const data = new Float32Array(batch * seq * 384);
						for (let i = 0; i < data.length; i++) data[i] = (i % 7) + 1;
						return { last_hidden_state: { data, dims: [batch, seq, 384] } };
					},
					release: async () => {
						released = true;
					},
				};
			},
		},
	};
	return {
		fakeOrt,
		FakeTokenizer,
		getState: () => ({ capturedPath, capturedOpts, released }),
	};
}

describe("local-embed-worker contract", () => {
	it("computes attention-mask weighted mean pooling with L2 normalization and rejects NaN", async () => {
		const worker = await import(WORKER_MODULE_URL.href);
		const hidden = new Float32Array([3, 0, 3, 8, 999, 999]);
		const mask = new BigInt64Array([1n, 1n, 0n]);
		const pooled = worker.meanPoolAndNormalize(hidden, mask, 1, 3, 2);
		expect(pooled).toHaveLength(1);
		expect(pooled[0][0]).toBeCloseTo(0.6, 6);
		expect(pooled[0][1]).toBeCloseTo(0.8, 6);
		expect(() => worker.validateEmbeddingVectors([[Number.NaN, 1]], 1, 2)).toThrow(/NaN/);
		expect(() => worker.validateEmbeddingVectors([[0, 0]], 1, 2)).toThrow(/zero-norm/i);
		expect(() => worker.validateEmbeddingVectors([[1, 2]], 1, 384)).toThrow(/dimension mismatch/i);
		expect(() => worker.assertQuantizedOnnxPath("../../evil_q8.onnx")).toThrow(/traversal/i);
	});

	it("creates ONNX session with CPU EP, interOpNumThreads=1, allow_spinning=0, and 384d output", async () => {
		const worker = await import(WORKER_MODULE_URL.href);
		const modelDir = await makeTempDir();
		await mkdir(join(modelDir, "onnx"), { recursive: true });
		await writeFile(join(modelDir, "onnx", "model_quantized.onnx"), "stub");
		await writeFile(join(modelDir, "tokenizer.json"), "{}");
		await writeFile(join(modelDir, "config.json"), JSON.stringify({ pad_token_id: 1 }));
		const { fakeOrt, FakeTokenizer, getState } = makeFakeEmbedOrt();

		await expect(
			worker.createLocalEmbedRunner({
				modelDir,
				onnxFile: "onnx/model.onnx",
				ortModule: fakeOrt,
				TokenizerClass: FakeTokenizer,
			}),
		).rejects.toThrow(/non-quantized/);

		const runner = await worker.createLocalEmbedRunner({
			modelDir,
			onnxFile: "onnx/model_quantized.onnx",
			ortModule: fakeOrt,
			TokenizerClass: FakeTokenizer,
			threads: 2,
		});
		const state = getState();
		expect(state.capturedPath).toBe(join(modelDir, "onnx", "model_quantized.onnx"));
		expect(state.capturedOpts).toMatchObject({
			executionProviders: ["cpu"],
			intraOpNumThreads: 2,
			interOpNumThreads: 1,
			extra: { session: { intra_op: { allow_spinning: "0" } } },
		});
		const res = await runner.embed(["query: 血管瘤消退机制", "passage: IH involution"]);
		expect(res.dimension).toBe(384);
		expect(res.vectors).toHaveLength(2);
		for (const vec of res.vectors) {
			expect(vec).toHaveLength(384);
			const norm = Math.sqrt(vec.reduce((sum: number, v: number) => sum + v * v, 0));
			expect(norm).toBeCloseTo(1, 5);
		}
		await runner.close();
		expect(getState().released).toBe(true);
	});
});
