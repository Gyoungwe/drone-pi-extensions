import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { DecisionPoint } from "./decision-point.js";
import { parseCorpusEvent, parseOutcomeEvent } from "./parser.js";

type EventBus = ExtensionAPI["events"];
interface Feedback {
	enabled: () => boolean;
	decisionModel: DecisionPoint;
}
const MAX_PENDING_CAPTURES = 256;
const DECISION_CORPUS_CHANNEL = "pi-fastbrain:corpus/v1";
const RECALL_OUTCOME_CHANNEL = "pi-fastbrain:outcome/v1";
export function listen(bus: EventBus, decisionModel: DecisionPoint, enabled: () => boolean) {
	const pending = new Map<string, Promise<unknown>>();
	const off = [
		onCorpusChannel(bus, { decisionModel, enabled }, pending),
		onOutcomeChannel(bus, { decisionModel, enabled }, pending),
	];
	return () => {
		for (const remove of off) remove();
		pending.clear();
	};
}
function onCorpusChannel(
	bus: EventBus,
	deps: Feedback,
	pendingCaptures: Map<string, Promise<unknown>>,
): () => void {
	return bus.on(DECISION_CORPUS_CHANNEL, (raw) => {
		if (!deps.enabled()) return;
		const record = parseCorpusEvent(raw);
		const recordExternal = deps.decisionModel?.recordExternalDecision;
		if (!record || !recordExternal) return;
		const key = `${record.question}:${record.traceId}`;
		const task = Promise.resolve(pendingCaptures.get(key))
			.catch(() => undefined)
			.then(() => recordExternal(record))
			.catch(() => undefined)
			.finally(() => {
				if (pendingCaptures.get(key) === task) pendingCaptures.delete(key);
			});
		if (!pendingCaptures.has(key) && pendingCaptures.size >= MAX_PENDING_CAPTURES) {
			const oldest = pendingCaptures.keys().next().value;
			if (oldest !== undefined) pendingCaptures.delete(oldest);
		}
		pendingCaptures.set(key, task);
	});
}

function onOutcomeChannel(
	bus: EventBus,
	deps: Feedback,
	pendingCaptures: Map<string, Promise<unknown>>,
): () => void {
	return bus.on(RECALL_OUTCOME_CHANNEL, (raw) => {
		if (!deps.enabled()) return;
		const parsed = parseOutcomeEvent(raw);
		const recordOutcome = deps.decisionModel?.recordOutcome;
		if (!parsed || !recordOutcome) return;
		const { question, traceId, outcome } = parsed;
		const inflight = pendingCaptures.get(`${question}:${traceId}`);
		void Promise.resolve(inflight)
			.catch(() => undefined)
			.then(() => recordOutcome(question, traceId, outcome))
			.catch(() => undefined);
	});
}
