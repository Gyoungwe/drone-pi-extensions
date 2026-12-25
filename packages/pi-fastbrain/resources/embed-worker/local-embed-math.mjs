/**
 * Pure tensor/pooling/validation helpers for the isolated local embedding worker.
 */

const QUANTIZED_ONNX_RE = /(?:^|\/)[^/]*(?:quantized|q8|int8)[^/]*\.onnx$/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

export function assertQuantizedOnnxPath(onnxFile) {
	const raw = String(onnxFile || "");
	if (!raw || raw.includes("\0")) {
		throw new Error(`Unsafe ONNX path for local embedding: ${JSON.stringify(onnxFile)}`);
	}
	const normalized = raw.replaceAll("\\", "/");
	if (normalized.startsWith("/") || WINDOWS_DRIVE_RE.test(normalized)) {
		throw new Error(`Absolute ONNX path is not allowed for local embedding: ${onnxFile}`);
	}
	const segments = normalized.split("/");
	if (segments.some((s) => !s || s === "." || s === "..")) {
		throw new Error(`Path traversal is not allowed in local embedding ONNX path: ${onnxFile}`);
	}
	const clean = segments.join("/");
	if (!QUANTIZED_ONNX_RE.test(clean)) {
		throw new Error(`Refusing non-quantized ONNX model for local embedding: ${onnxFile}`);
	}
	return clean;
}

/**
 * Attention-mask weighted Mean Pooling followed by L2 normalization.
 * `hiddenData` is a flat array representing `[batchSize, seqLen, hiddenSize]`.
 * `attentionMask` is a flat array representing `[batchSize, seqLen]`.
 */
export function meanPoolAndNormalize(hiddenData, attentionMask, batchSize, seqLen, hiddenSize) {
	if (batchSize <= 0 || seqLen <= 0 || hiddenSize <= 0) {
		throw new Error(`Invalid tensor dimensions: [${batchSize}, ${seqLen}, ${hiddenSize}]`);
	}
	const vectors = [];
	for (let b = 0; b < batchSize; b++) {
		const pooled = new Float64Array(hiddenSize);
		let maskSum = 0;
		for (let t = 0; t < seqLen; t++) {
			const maskVal = Number(attentionMask[b * seqLen + t] ?? 0);
			if (maskVal <= 0) continue;
			maskSum += maskVal;
			const base = (b * seqLen + t) * hiddenSize;
			for (let d = 0; d < hiddenSize; d++) {
				pooled[d] += Number(hiddenData[base + d]) * maskVal;
			}
		}
		if (!(maskSum > 0)) {
			throw new Error(`Zero attention mask sum for batch item ${b}`);
		}
		let sqNorm = 0;
		for (let d = 0; d < hiddenSize; d++) {
			const mean = pooled[d] / maskSum;
			if (!Number.isFinite(mean)) throw new Error(`Non-finite pooled value at [${b}, ${d}]`);
			pooled[d] = mean;
			sqNorm += mean * mean;
		}
		const norm = Math.sqrt(sqNorm);
		if (!Number.isFinite(norm) || !(norm > 0)) {
			throw new Error(`Invalid L2 norm (${norm}) for batch item ${b}`);
		}
		const vec = new Array(hiddenSize);
		for (let d = 0; d < hiddenSize; d++) {
			const normalized = pooled[d] / norm;
			if (!Number.isFinite(normalized)) throw new Error(`Non-finite normalized value at [${b}, ${d}]`);
			vec[d] = normalized;
		}
		vectors.push(vec);
	}
	return vectors;
}

export function validateEmbeddingVectors(vectors, expectedCount, expectedDimension) {
	if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
		throw new Error(
			`Expected ${expectedCount} embedding vectors, got ${Array.isArray(vectors) ? vectors.length : "non-array"}`,
		);
	}
	for (let i = 0; i < vectors.length; i++) {
		const vec = vectors[i];
		if (!Array.isArray(vec) || vec.length !== expectedDimension) {
			throw new Error(
				`Embedding dimension mismatch at index ${i}: expected ${expectedDimension}, got ${Array.isArray(vec) ? vec.length : "invalid"}`,
			);
		}
		let sqNorm = 0;
		for (let d = 0; d < vec.length; d++) {
			if (typeof vec[d] !== "number" || !Number.isFinite(vec[d])) {
				throw new Error(`Embedding contains NaN or Infinity at [${i}, ${d}]`);
			}
			sqNorm += vec[d] * vec[d];
		}
		if (!(sqNorm > 0)) {
			throw new Error(`Embedding contains zero-norm vector at index ${i}`);
		}
	}
	return vectors;
}

export function buildEmbedFeeds(ort, encodedBatch, padId, inputNames) {
	const batchSize = encodedBatch.length;
	let maxSeqLen = 1;
	for (const ids of encodedBatch) {
		if (ids.length > maxSeqLen) maxSeqLen = ids.length;
	}
	const inputIds = new BigInt64Array(batchSize * maxSeqLen).fill(BigInt(padId));
	const attentionMask = new BigInt64Array(batchSize * maxSeqLen);
	for (let b = 0; b < batchSize; b++) {
		const ids = encodedBatch[b];
		for (let t = 0; t < ids.length; t++) {
			inputIds[b * maxSeqLen + t] = BigInt(ids[t]);
			attentionMask[b * maxSeqLen + t] = 1n;
		}
	}
	const feeds = {
		input_ids: new ort.Tensor("int64", inputIds, [batchSize, maxSeqLen]),
		attention_mask: new ort.Tensor("int64", attentionMask, [batchSize, maxSeqLen]),
	};
	if (Array.isArray(inputNames) && inputNames.includes("token_type_ids")) {
		feeds.token_type_ids = new ort.Tensor("int64", new BigInt64Array(batchSize * maxSeqLen), [
			batchSize,
			maxSeqLen,
		]);
	}
	return { feeds, attentionMask, batchSize, maxSeqLen };
}
