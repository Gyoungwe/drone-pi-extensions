#!/usr/bin/env node
/**
 * Isolated Node ONNX worker for local multilingual 384-dim embeddings (`__local__`).
 *
 * Iron Laws:
 * 1. Runs exclusively in an isolated child process (never loads ONNX/Tokenizer on the main thread).
 * 2. Locks q8 quantized ONNX weights (`onnx/model_quantized.onnx`), CPU EP only,
 *    interOpNumThreads=1, bounded intraOpNumThreads, allow_spinning="0".
 * 3. Attention-mask weighted Mean Pooling + L2 normalization + strict dimension/finite validation.
 * 4. Deterministic `session.release()` + `process.exit(0)` on idle shutdown -> 0 MB / 0% CPU.
 */

import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import {
	assertQuantizedOnnxPath,
	buildEmbedFeeds,
	meanPoolAndNormalize,
	validateEmbeddingVectors,
} from "./local-embed-math.mjs";

export { assertQuantizedOnnxPath, meanPoolAndNormalize, validateEmbeddingVectors };

const DEFAULT_ONNX_FILE = "onnx/model_quantized.onnx";
const DEFAULT_MAX_LENGTH = 512;
const DEFAULT_DIMENSION = 384;
const MAX_CPU_THREADS = 4;

export function resolveDefaultThreads() {
	const cpus =
		typeof os.availableParallelism === "function"
			? os.availableParallelism()
			: Array.isArray(os.cpus())
				? os.cpus().length
				: 1;
	return Math.min(MAX_CPU_THREADS, Math.max(1, cpus >> 1 || 1));
}

export function loadOrtModule(runtimeDir) {
	const candidates = [];
	if (runtimeDir) {
		candidates.push(path.join(runtimeDir, "package.json"));
		candidates.push(path.join(runtimeDir, "node_modules", "onnxruntime-node", "package.json"));
	}
	for (const anchor of candidates) {
		if (!existsSync(anchor)) continue;
		const req = createRequire(anchor);
		if (anchor.endsWith(path.join("onnxruntime-node", "package.json"))) return req(".");
		return req("onnxruntime-node");
	}
	if (runtimeDir) throw new Error(`onnxruntime-node not found under runtimeDir: ${runtimeDir}`);
	return createRequire(import.meta.url)("onnxruntime-node");
}

export function loadTokenizerClass(tokenizersEntry, runtimeDir) {
	if (tokenizersEntry) {
		const resolved = path.resolve(tokenizersEntry);
		const req = createRequire(resolved);
		const mod = resolved.endsWith("package.json") ? req("@huggingface/tokenizers") : req(resolved);
		if (mod?.Tokenizer) return mod.Tokenizer;
	}
	if (runtimeDir && existsSync(path.join(runtimeDir, "package.json"))) {
		try {
			const mod = createRequire(path.join(runtimeDir, "package.json"))("@huggingface/tokenizers");
			if (mod?.Tokenizer) return mod.Tokenizer;
		} catch {
			// Fall through to standard module resolution.
		}
	}
	const mod = createRequire(import.meta.url)("@huggingface/tokenizers");
	if (!mod?.Tokenizer) throw new Error("Failed to load Tokenizer from @huggingface/tokenizers");
	return mod.Tokenizer;
}

async function readOptionalJson(filePath, fallback) {
	if (!existsSync(filePath)) return fallback;
	return JSON.parse(await readFile(filePath, "utf8"));
}

async function runSingleEmbedBatch(ctx, texts) {
	if (!Array.isArray(texts) || texts.length === 0) {
		return { vectors: [], dimension: ctx.expectedDimension };
	}
	const encoded = texts.map((text) => {
		const res = ctx.tokenizer.encode(String(text), { add_special_tokens: true });
		const ids = Array.from(res.ids ?? []);
		return ids.length > ctx.maxLength ? ids.slice(0, ctx.maxLength) : ids.length > 0 ? ids : [ctx.padId];
	});
	const { feeds, attentionMask, batchSize, maxSeqLen } = buildEmbedFeeds(
		ctx.ort,
		encoded,
		ctx.padId,
		ctx.session.inputNames,
	);
	const out = await ctx.session.run(feeds);
	const hidden = out.last_hidden_state ?? Object.values(out)[0];
	if (!hidden?.data || !Array.isArray(hidden.dims) || hidden.dims.length !== 3) {
		throw new Error("ONNX embedding session did not return a 3D last_hidden_state tensor");
	}
	if (hidden.dims[0] !== batchSize || hidden.dims[1] !== maxSeqLen) {
		throw new Error(
			`ONNX embedding tensor shape mismatch: expected [${batchSize}, ${maxSeqLen}, *], got [${hidden.dims.join(", ")}]`,
		);
	}
	const pooled = meanPoolAndNormalize(hidden.data, attentionMask, batchSize, maxSeqLen, hidden.dims[2]);
	validateEmbeddingVectors(pooled, batchSize, ctx.expectedDimension);
	return { vectors: pooled, dimension: ctx.expectedDimension };
}

function resolveContainedModelFile(modelDir, realModelDir, relPath) {
	const target = path.resolve(modelDir, relPath);
	if (!target.startsWith(modelDir + path.sep)) {
		throw new Error(`Local embedding file escapes model directory: ${relPath}`);
	}
	if (existsSync(target)) {
		const realTarget = realpathSync(target);
		if (!realTarget.startsWith(realModelDir + path.sep)) {
			throw new Error(`Local embedding symlink escapes model directory: ${relPath}`);
		}
	}
	return target;
}

export async function createLocalEmbedRunner(options) {
	const t0 = performance.now();
	const modelDir = path.resolve(options.modelDir);
	const realModelDir = existsSync(modelDir) ? realpathSync(modelDir) : modelDir;
	const onnxFile = assertQuantizedOnnxPath(options.onnxFile || DEFAULT_ONNX_FILE);
	const onnxPath = resolveContainedModelFile(modelDir, realModelDir, onnxFile);
	const configPath = resolveContainedModelFile(modelDir, realModelDir, "config.json");
	const tokenizerPath = resolveContainedModelFile(modelDir, realModelDir, "tokenizer.json");
	const tokCfgPath = resolveContainedModelFile(modelDir, realModelDir, "tokenizer_config.json");
	const expectedDimension = Number.isInteger(options.dimension) ? options.dimension : DEFAULT_DIMENSION;
	const maxLength = Number.isInteger(options.maxLength) ? options.maxLength : DEFAULT_MAX_LENGTH;
	const ort = options.ortModule ?? loadOrtModule(options.runtimeDir);
	const TokenizerClass =
		options.TokenizerClass ?? loadTokenizerClass(options.tokenizersEntry, options.runtimeDir);

	const config = await readOptionalJson(configPath, {});
	const tokJson = JSON.parse(await readFile(tokenizerPath, "utf8"));
	const tokCfg = await readOptionalJson(tokCfgPath, {});
	const tokenizer = new TokenizerClass(tokJson, tokCfg);
	const padId =
		typeof config.pad_token_id === "number"
			? config.pad_token_id
			: (tokenizer.token_to_id(typeof tokCfg.pad_token === "string" ? tokCfg.pad_token : "<pad>") ?? 1);

	const threads = Math.min(
		Math.max(1, Number.isFinite(options.threads) ? Math.floor(options.threads) : resolveDefaultThreads()),
		MAX_CPU_THREADS,
	);
	const session = await ort.InferenceSession.create(onnxPath, {
		executionProviders: ["cpu"],
		graphOptimizationLevel: "all",
		intraOpNumThreads: threads,
		interOpNumThreads: 1,
		enableCpuMemArena: false,
		enableMemPattern: false,
		extra: { session: { intra_op: { allow_spinning: "0" } } },
	});
	const loadMs = Math.round((performance.now() - t0) * 10) / 10;
	const ctx = { ort, session, tokenizer, padId, maxLength, expectedDimension };

	let chain = Promise.resolve();
	const embed = (texts, isCancelled) => {
		const run = () => {
			if (typeof isCancelled === "function" && isCancelled()) {
				throw new Error("Local embed request canceled before execution");
			}
			return runSingleEmbedBatch(ctx, texts);
		};
		const task = chain.then(run, run);
		chain = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	};
	return {
		dimension: expectedDimension,
		loadMs,
		embed,
		close: async () => {
			if (typeof session.release === "function") await session.release();
		},
	};
}

function sendIpc(payload) {
	if (typeof process.send === "function" && process.connected) process.send(payload);
}

export async function handleEmbedIpcMessage(runner, msg, state, reply = sendIpc) {
	if (!msg || typeof msg !== "object") return;
	const { id, type, payload } = msg;
	if (type === "ping") return reply({ id, ok: true, result: { pid: process.pid, ready: true } });
	if (type === "shutdown") return state.shutdown(id);
	if (type === "cancel") {
		if (typeof payload?.taskId === "string" && state.cancelled) {
			state.cancelled.add(payload.taskId);
			while (state.cancelled.size > 512) {
				const oldest = state.cancelled.values().next().value;
				if (oldest === undefined) break;
				state.cancelled.delete(oldest);
			}
		}
		return;
	}
	if (type !== "embed") return reply({ id, ok: false, error: `Unknown message type: ${String(type)}` });
	if (state.shuttingDown) return reply({ id, ok: false, error: "Local embed worker shutting down" });
	if (state.cancelled?.has(id)) {
		state.cancelled.delete(id);
		return reply({ id, ok: false, error: "Local embed request canceled before start" });
	}
	state.inFlight += 1;
	try {
		const result = await runner.embed(payload?.texts, () => Boolean(state.cancelled?.has(id)));
		if (state.cancelled?.has(id)) {
			state.cancelled.delete(id);
			return reply({ id, ok: false, error: "Local embed request canceled" });
		}
		reply({ id, ok: true, result });
	} catch (error) {
		reply({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
	} finally {
		state.cancelled?.delete(id);
		state.inFlight -= 1;
		if (state.inFlight === 0) state.notifyIdle();
	}
}

async function runIpcWorker() {
	const modelDir = process.env.EMBED_MODEL_DIR;
	if (!modelDir) {
		sendIpc({ type: "init_error", error: "EMBED_MODEL_DIR is required" });
		process.exit(1);
	}
	const parsedThreads = process.env.EMBED_THREADS ? Number(process.env.EMBED_THREADS) : undefined;
	const parsedDim = process.env.EMBED_DIMENSION ? Number(process.env.EMBED_DIMENSION) : undefined;
	const parsedMaxLen = process.env.EMBED_MAX_LENGTH ? Number(process.env.EMBED_MAX_LENGTH) : undefined;
	let runner;
	try {
		runner = await createLocalEmbedRunner({
			modelDir,
			runtimeDir: process.env.EMBED_RUNTIME_DIR || undefined,
			onnxFile: process.env.EMBED_ONNX_FILE || DEFAULT_ONNX_FILE,
			dimension: Number.isInteger(parsedDim) ? parsedDim : DEFAULT_DIMENSION,
			maxLength: Number.isInteger(parsedMaxLen) ? parsedMaxLen : DEFAULT_MAX_LENGTH,
			threads: Number.isFinite(parsedThreads) ? parsedThreads : undefined,
			tokenizersEntry: process.env.EMBED_TOKENIZERS_ENTRY || undefined,
		});
	} catch (error) {
		sendIpc({ type: "init_error", error: error instanceof Error ? error.message : String(error) });
		process.exit(1);
	}
	sendIpc({ type: "ready", pid: process.pid, loadMs: runner.loadMs, dimension: runner.dimension });
	const idleWaiters = [];
	const state = {
		inFlight: 0,
		shuttingDown: false,
		cancelled: new Set(),
		notifyIdle: () => {
			while (idleWaiters.length) idleWaiters.pop()();
		},
		shutdown: async (id) => {
			if (state.shuttingDown) return;
			state.shuttingDown = true;
			if (state.inFlight > 0) {
				await Promise.race([
					new Promise((resolve) => idleWaiters.push(resolve)),
					new Promise((resolve) => setTimeout(resolve, 2500)),
				]);
			}
			try {
				await runner.close();
			} finally {
				if (id !== undefined) sendIpc({ id, ok: true, result: { closed: true } });
				process.exit(0);
			}
		},
	};
	process.on("SIGTERM", () => void state.shutdown(undefined));
	process.on("SIGINT", () => void state.shutdown(undefined));
	process.on("disconnect", () => void state.shutdown(undefined));
	process.on("message", (msg) => void handleEmbedIpcMessage(runner, msg, state));
}

const isEntrypoint =
	typeof process.argv[1] === "string" &&
	existsSync(process.argv[1]) &&
	import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isEntrypoint && process.argv.includes("--worker")) {
	void runIpcWorker();
}
