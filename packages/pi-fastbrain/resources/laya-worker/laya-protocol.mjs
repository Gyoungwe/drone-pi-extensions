/**
 * Pure protocol encoding, decoding, score normalization, and recall-rerank
 * unpacking helpers for the local Laya ONNX worker (mmBERT-base).
 *
 * Kept dependency-free so unit tests can import and verify all protocol rules
 * without requiring onnxruntime-node or model weights.
 */

export const QTYPES = Object.freeze({ choice: 0, score: 1, noul: 2 });
export const QTYPE_NAMES = Object.freeze(["choice", "score", "noul"]);

export const RERANK_RELEVANT_QUESTION = Object.freeze({
	type: "noul",
	instructions:
		"Is this recalled candidate note or memory directly relevant and useful for answering the user's request?",
	labels: Object.freeze({ false: "irrelevant", true: "relevant" }),
});

const RERANK_SLOT_KEY_RE = /^c\d+$/;
const CANDIDATE_LINE_RE = /^(c\d+)\[(.+?)\]:\s*(.*)$/;

export function round4(x) {
	return Math.round(x * 1e4) / 1e4;
}

export function clampUnit(x) {
	if (typeof x !== "number" || !Number.isFinite(x)) return 0;
	if (x <= 0) return 0;
	if (x >= 1) return 1;
	return x;
}

export function pyJsonDumps(value) {
	if (value === null || value === undefined) return "null";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") return Number.isInteger(value) ? String(value) : JSON.stringify(value);
	if (typeof value === "boolean") return value ? "true" : "false";
	if (Array.isArray(value)) return `[${value.map(pyJsonDumps).join(", ")}]`;
	const entries = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pyJsonDumps(v)}`);
	return `{${entries.join(", ")}}`;
}

export function serializeState(state) {
	return typeof state === "string" ? state : pyJsonDumps(state);
}

export function toInternalQuestion(qdef) {
	const rawType = qdef.type === "bool" ? "noul" : qdef.type;
	let crit = qdef.criteria;
	if (rawType === "choice" && Array.isArray(crit)) {
		crit = Object.fromEntries(crit.map((c) => [String(c), null]));
	} else if (rawType === "noul" && crit && typeof crit === "object") {
		crit = Object.fromEntries(Object.entries(crit).map(([k, v]) => [String(k).toLowerCase(), v]));
	}
	const ins = typeof qdef.instructions === "string" ? qdef.instructions : pyJsonDumps(qdef.instructions);
	const q = { t: rawType, ins, crit };
	if ("labels" in qdef && qdef.labels) q.labels = qdef.labels;
	return q;
}

function renderCriterion(value) {
	return typeof value === "string" ? value : pyJsonDumps(value);
}

export function renderOptions(q) {
	if (q.t === "choice") {
		return Object.entries(q.crit || {}).map(([k, v]) =>
			v === null || v === "" || v === undefined ? String(k) : `${k}: ${renderCriterion(v)}`,
		);
	}
	if (q.t === "score") {
		const list = Array.isArray(q.crit) ? q.crit : [];
		return list.map((c, i) => `level ${i}: ${renderCriterion(c)}`);
	}
	const crit = q.crit || {};
	const labels = q.labels || { false: "false", true: "true" };
	const noDesc =
		crit.false !== null && crit.false !== "" && crit.false !== undefined
			? renderCriterion(crit.false)
			: "no, the statement does not hold";
	const yesDesc =
		crit.true !== null && crit.true !== "" && crit.true !== undefined
			? renderCriterion(crit.true)
			: "yes, the statement holds";
	return [`${labels.false}: ${noDesc}`, `${labels.true}: ${yesDesc}`];
}

function clampTemp(v) {
	return typeof v === "number" && Number.isFinite(v) ? Math.min(5.0, Math.max(0.5, v)) : 1.0;
}

export function temperatureFor(cfg, qtype, k) {
	const bucket = k <= 2 ? "2" : k <= 5 ? "3-5" : k <= 10 ? "6-10" : "11+";
	const byOpt = cfg?.temperature_by_options;
	const bucketVal = byOpt ? byOpt[`${QTYPE_NAMES[qtype]}:${bucket}`] : undefined;
	if (typeof bucketVal === "number" && Number.isFinite(bucketVal)) return clampTemp(bucketVal);
	const base = Array.isArray(cfg?.temperature) ? cfg.temperature[qtype] : 1.0;
	return clampTemp(base);
}

export function softmax(values) {
	if (values.length === 0) return [];
	let maxVal = -Infinity;
	for (const x of values) if (x > maxVal) maxVal = x;
	const exps = values.map((x) => Math.exp(x - maxVal));
	let sum = 0;
	for (const e of exps) sum += e;
	return sum > 0 ? exps.map((e) => e / sum) : values.map(() => 1 / values.length);
}

export function buildSequence(encode, ids, state, q, maxLen, headMaxLen) {
	const scrub = (s) => s.split(ids.maskTok).join(" ");
	const opts = renderOptions(q);
	let headIds = encode(`${q.t} question: ${scrub(q.ins)}`);
	let optIds = opts.map((o) => [ids.mask, ...encode(` ${scrub(o)}`).slice(0, 48)]);
	const sumLen = (xs) => xs.reduce((acc, item) => acc + item.length, 0);
	let optBudget = headMaxLen - sumLen(optIds);
	if (optBudget < 16) {
		const per = Math.max(4, Math.floor((headMaxLen - 16) / Math.max(1, optIds.length)));
		optIds = optIds.map((o) => o.slice(0, per));
		optBudget = headMaxLen - sumLen(optIds);
	}
	headIds = headIds.slice(0, Math.max(8, optBudget));
	const seq = [ids.cls, ...headIds, ids.sep];
	const markers = [];
	for (const opt of optIds) {
		markers.push(seq.length);
		seq.push(...opt);
	}
	seq.push(ids.sep);
	const room = Math.max(0, maxLen - seq.length - 1);
	const stateIds = encode(scrub(serializeState(state)));
	const sliced = Array.isArray(state)
		? stateIds.slice(Math.max(0, stateIds.length - room))
		: stateIds.slice(0, room);
	seq.push(...sliced, ids.sep);
	return { ids: seq.slice(0, maxLen), markers: markers.filter((m) => m < maxLen) };
}

export function decodeAnswer(q, logitsRow, k, temp) {
	const scaled = [];
	for (let j = 0; j < k; j++) scaled.push(logitsRow[j] / temp);
	const probs = softmax(scaled);
	const ansConf = clampUnit(round4(probs.length > 0 ? Math.max(...probs) : 0));

	if (q.t === "choice") {
		const keys = Object.keys(q.crit || {});
		let best = 0;
		for (let j = 1; j < probs.length; j++) {
			if (probs[j] > probs[best]) best = j;
		}
		return {
			type: "choice",
			choice: keys[best] ?? "",
			probabilities: Object.fromEntries(keys.map((kk, j) => [kk, clampUnit(round4(probs[j] ?? 0))])),
			confidence: ansConf,
			answer_confidence: ansConf,
		};
	}

	if (q.t === "score") {
		let expected = 0;
		for (let j = 0; j < probs.length; j++) expected += j * probs[j];
		const normalized = clampUnit(round4(expected / Math.max(1, k - 1)));
		return {
			type: "score",
			score: normalized,
			probabilities: Object.fromEntries(probs.map((v, j) => [String(j), clampUnit(round4(v))])),
			confidence: ansConf,
			answer_confidence: ansConf,
		};
	}

	const prob = clampUnit(round4(probs[1] ?? 0));
	return {
		type: "noul",
		noul: prob,
		confidence: ansConf,
		answer_confidence: ansConf,
	};
}

export function parseRerankCandidates(text) {
	const parsed = new Map();
	if (typeof text !== "string") return parsed;
	for (const rawLine of text.split(/\r?\n/u)) {
		const match = CANDIDATE_LINE_RE.exec(rawLine.trim());
		if (!match) continue;
		parsed.set(match[1], { title: match[2].trim(), summary: match[3].trim() });
	}
	return parsed;
}

export function detectRecallRerank(state, questions) {
	if (!state || typeof state !== "object" || Array.isArray(state)) return null;
	if (typeof state.candidates !== "string") return null;
	const entries = Object.entries(questions || {});
	if (entries.length === 0) return null;
	for (const [key, qdef] of entries) {
		if (!RERANK_SLOT_KEY_RE.test(key)) return null;
		const t = qdef && typeof qdef === "object" ? qdef.type : undefined;
		if (t !== "noul" && t !== "bool") return null;
	}
	return {
		request: typeof state.request === "string" ? state.request.trim() : "",
		slots: entries.map(([key]) => key),
		parsed: parseRerankCandidates(state.candidates),
	};
}

export function buildRerankBatchInputs(rerank) {
	const presentSlots = [];
	const presentStates = [];
	const absentSlots = [];
	for (const slot of rerank.slots) {
		const item = rerank.parsed.get(slot);
		if (!item) {
			absentSlots.push(slot);
			continue;
		}
		presentSlots.push(slot);
		presentStates.push({
			request: rerank.request,
			candidateSource: "recalled",
			candidateTitle: item.title,
			candidateSummary: item.summary,
		});
	}
	return { presentSlots, presentStates, absentSlots };
}

export function assembleRerankAnswers(presentSlots, batchResults, absentSlots) {
	const answers = {};
	for (let i = 0; i < presentSlots.length; i++) {
		const rel = batchResults[i]?.answers?.relevant;
		answers[presentSlots[i]] = rel ?? { type: "noul", noul: 0, confidence: 1, answer_confidence: 1 };
	}
	for (const slot of absentSlots) {
		answers[slot] = { type: "noul", noul: 0, confidence: 1, answer_confidence: 1 };
	}
	return { answers };
}
