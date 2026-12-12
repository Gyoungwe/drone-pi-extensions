#!/usr/bin/env node
/**
 * Standalone Node ONNX worker for local Laya (mmBERT-base) System One inference.
 *
 * - Dynamically loads `onnxruntime-node` from the user's on-demand runtime dir.
 * - Uses external `.data` fp16 ONNX with CPU EP, bounded threads, allow_spinning=0.
 * - Communicates with the host loopback bridge over Node IPC.
 */

import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import {
	assembleRerankAnswers,
	buildRerankBatchInputs,
	buildSequence,
	decodeAnswer,
	detectRecallRerank,
	QTYPES,
	RERANK_RELEVANT_QUESTION,
	temperatureFor,
	toInternalQuestion,
} from "./laya-protocol.mjs";

const DEFAULT_ONNX_FILE = "laya.fp16.onnx";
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

function resolveTokenizerFile(modelDir, filename) {
	const nested = path.join(modelDir, "tokenizer", filename);
	if (existsSync(nested)) return nested;
	const root = path.join(modelDir, filename);
	if (existsSync(root)) return root;
	throw new Error(`Missing tokenizer file ${filename} in ${modelDir}`);
}

function resolveSpecialTokenIds(tokenizer, tokCfg) {
	const readToken = (name, fallback) => {
		const str = typeof tokCfg[name] === "string" && tokCfg[name] ? tokCfg[name] : fallback;
		const id = tokenizer.token_to_id(str);
		if (id === undefined || id === null) throw new Error(`Missing special token ${name}=${str}`);
		return { str, id };
	};
	const cls = readToken("cls_token", "<bos>");
	const sep = readToken("sep_token", "<eos>");
	const mask = readToken("mask_token", "<mask>");
	const pad = readToken("pad_token", "<pad>");
	return { cls: cls.id, sep: sep.id, mask: mask.id, pad: pad.id, maskTok: mask.str };
}

function buildBatchTensors(ort, items, padId) {
	const n = items.length;
	let maxSeqLen = 1;
	let maxMarkers = 2;
	for (const it of items) {
		if (it.ids.length > maxSeqLen) maxSeqLen = it.ids.length;
		if (it.markers.length > maxMarkers) maxMarkers = it.markers.length;
	}
	const inputIds = new BigInt64Array(n * maxSeqLen).fill(BigInt(padId));
	const attention = new BigInt64Array(n * maxSeqLen);
	const markerPos = new BigInt64Array(n * maxMarkers);
	const markerMask = new Uint8Array(n * maxMarkers);
	const qtype = new BigInt64Array(n);
	for (let i = 0; i < n; i++) {
		const it = items[i];
		for (let j = 0; j < it.ids.length; j++) {
			inputIds[i * maxSeqLen + j] = BigInt(it.ids[j]);
			attention[i * maxSeqLen + j] = 1n;
		}
		for (let j = 0; j < it.markers.length; j++) {
			markerPos[i * maxMarkers + j] = BigInt(it.markers[j]);
			markerMask[i * maxMarkers + j] = 1;
		}
		qtype[i] = BigInt(it.qtype);
	}
	return {
		maxMarkers,
		feeds: {
			input_ids: new ort.Tensor("int64", inputIds, [n, maxSeqLen]),
			attention_mask: new ort.Tensor("int64", attention, [n, maxSeqLen]),
			marker_pos: new ort.Tensor("int64", markerPos, [n, maxMarkers]),
			marker_mask: new ort.Tensor("bool", markerMask, [n, maxMarkers]),
			qtype: new ort.Tensor("int64", qtype, [n]),
		},
	};
}

async function runBatchInference(ctx, states, questions) {
	const qids = Object.keys(questions || {});
	if (states.length === 0 || qids.length === 0) return states.map(() => ({ answers: {} }));
	const maxLen = ctx.cfg.max_len ?? 768;
	const headMaxLen = ctx.cfg.head_max_len ?? 448;
	const items = [];
	for (let si = 0; si < states.length; si++) {
		for (const qid of qids) {
			const q = toInternalQuestion(questions[qid]);
			const qtype = QTYPES[q.t];
			if (qtype === undefined) throw new Error(`Unsupported question type for ${qid}: ${String(q.t)}`);
			const { ids: seqIds, markers } = buildSequence(ctx.encode, ctx.ids, states[si], q, maxLen, headMaxLen);
			items.push({ si, qid, q, ids: seqIds, markers, qtype });
		}
	}
	const { maxMarkers, feeds } = buildBatchTensors(ctx.ort, items, ctx.ids.pad);
	const out = await ctx.session.run(feeds);
	const logitsData = out.logits?.data;
	if (!logitsData) throw new Error("ONNX session output missing logits tensor");
	const results = Array.from({ length: states.length }, () => ({ answers: {} }));
	for (let r = 0; r < items.length; r++) {
		const it = items[r];
		const k = it.markers.length;
		const temp = temperatureFor(ctx.cfg, it.qtype, k);
		const row = [];
		for (let j = 0; j < k; j++) row.push(Number(logitsData[r * maxMarkers + j]));
		results[it.si].answers[it.qid] = decodeAnswer(it.q, row, k, temp);
	}
	return results;
}

export async function createLocalLayaRunner(options) {
	const t0 = performance.now();
	const modelDir = path.resolve(options.modelDir);
	const onnxFile = options.onnxFile || DEFAULT_ONNX_FILE;
	const ort = options.ortModule ?? loadOrtModule(options.runtimeDir);
	const TokenizerClass =
		options.TokenizerClass ?? loadTokenizerClass(options.tokenizersEntry, options.runtimeDir);

	const cfg = JSON.parse(await readFile(path.join(modelDir, "rl_agent_config.json"), "utf8"));
	const tokJson = JSON.parse(await readFile(resolveTokenizerFile(modelDir, "tokenizer.json"), "utf8"));
	const tokCfg = JSON.parse(await readFile(resolveTokenizerFile(modelDir, "tokenizer_config.json"), "utf8"));
	const tokenizer = new TokenizerClass(tokJson, tokCfg);
	const ids = resolveSpecialTokenIds(tokenizer, tokCfg);
	const encode = (text) => tokenizer.encode(text, { add_special_tokens: false }).ids;

	const threads = Math.min(
		Math.max(1, Number.isFinite(options.threads) ? Math.floor(options.threads) : resolveDefaultThreads()),
		MAX_CPU_THREADS,
	);
	const session = await ort.InferenceSession.create(path.join(modelDir, onnxFile), {
		executionProviders: ["cpu"],
		graphOptimizationLevel: "all",
		intraOpNumThreads: threads,
		interOpNumThreads: 1,
		enableCpuMemArena: false,
		enableMemPattern: false,
		extra: { session: { intra_op: { allow_spinning: "0" } } },
	});
	const loadMs = Math.round((performance.now() - t0) * 10) / 10;
	const ctx = { ort, session, cfg, ids, encode };

	let inferenceChain = Promise.resolve();
	const predictBatch = (states, questions) => {
		const task = inferenceChain.then(
			() => runBatchInference(ctx, states, questions),
			() => runBatchInference(ctx, states, questions),
		);
		inferenceChain = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	};
	const predict = async (state, questions) => {
		const rerank = detectRecallRerank(state, questions);
		if (rerank) {
			const { presentSlots, presentStates, absentSlots } = buildRerankBatchInputs(rerank);
			const batchResults =
				presentStates.length > 0
					? await predictBatch(presentStates, { relevant: RERANK_RELEVANT_QUESTION })
					: [];
			return assembleRerankAnswers(presentSlots, batchResults, absentSlots);
		}
		const results = await predictBatch([state], questions);
		return results[0] ?? { answers: {} };
	};
	return {
		cfg,
		ids,
		loadMs,
		predictBatch,
		predict,
		close: async () => {
			if (typeof session.release === "function") await session.release();
		},
	};
}

function sendIpc(payload) {
	if (typeof process.send === "function" && process.connected) process.send(payload);
}

export async function handleIpcMessage(runner, msg, state, reply = sendIpc) {
	if (!msg || typeof msg !== "object") return;
	const { id, type, payload } = msg;
	if (type === "ping") return reply({ id, ok: true, result: { pid: process.pid, ready: true } });
	if (type === "shutdown") return state.shutdown(id);
	if (type !== "predict") return reply({ id, ok: false, error: `Unknown message type: ${String(type)}` });
	if (state.shuttingDown) return reply({ id, ok: false, error: "Laya worker shutting down" });
	state.inFlight += 1;
	const prev = state.predictChain ?? Promise.resolve();
	const run = prev.then(
		() => runner.predict(payload?.state, payload?.questions),
		() => runner.predict(payload?.state, payload?.questions),
	);
	state.predictChain = run.then(
		() => undefined,
		() => undefined,
	);
	try {
		const result = await run;
		reply({ id, ok: true, result });
	} catch (error) {
		reply({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
	} finally {
		state.inFlight -= 1;
		if (state.inFlight === 0) state.notifyIdle();
	}
}

async function runIpcWorker() {
	const modelDir = process.env.LAYA_MODEL_DIR;
	if (!modelDir) {
		sendIpc({ type: "init_error", error: "LAYA_MODEL_DIR is required" });
		process.exit(1);
	}
	const parsedThreads = process.env.LAYA_THREADS ? Number(process.env.LAYA_THREADS) : undefined;
	let runner;
	try {
		runner = await createLocalLayaRunner({
			modelDir,
			runtimeDir: process.env.LAYA_RUNTIME_DIR || undefined,
			onnxFile: process.env.LAYA_ONNX_FILE || DEFAULT_ONNX_FILE,
			threads: Number.isFinite(parsedThreads) ? parsedThreads : undefined,
			tokenizersEntry: process.env.LAYA_TOKENIZERS_ENTRY || undefined,
		});
	} catch (error) {
		sendIpc({ type: "init_error", error: error instanceof Error ? error.message : String(error) });
		process.exit(1);
	}
	sendIpc({ type: "ready", pid: process.pid, loadMs: runner.loadMs });
	const idleWaiters = [];
	const state = {
		inFlight: 0,
		shuttingDown: false,
		predictChain: Promise.resolve(),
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
	process.on("message", (msg) => void handleIpcMessage(runner, msg, state));
}

// ESM `import.meta.url` is the realpath; compare against the realpath of argv[1] so a symlinked install
// or temp dir (e.g. macOS /var -> /private/var) does not silently skip the worker and exit 0.
const isEntrypoint =
	typeof process.argv[1] === "string" &&
	existsSync(process.argv[1]) &&
	import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isEntrypoint && process.argv.includes("--worker")) {
	void runIpcWorker();
}
