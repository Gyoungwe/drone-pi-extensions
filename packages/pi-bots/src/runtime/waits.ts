import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS } from "../events.js";
import { isWaitEventTopic, listArmedWaits, markWaitFired, matchWaitFilter } from "../store/waits.js";
import type { WaitRecord } from "../types.js";
import { getRuntimeState } from "./state.js";

export interface WaitEmitPayload {
	topic?: unknown;
	payload?: unknown;
	sessionId?: unknown;
}

export function processWaitEvent(pi: ExtensionAPI, rawEvent: unknown, agentDir?: string): WaitRecord[] {
	if (!rawEvent || typeof rawEvent !== "object") return [];
	const event = rawEvent as WaitEmitPayload;
	const payload =
		event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
			? (event.payload as Record<string, unknown>)
			: {};
	const sessionId = typeof event.sessionId === "string" ? event.sessionId : undefined;

	if (event.topic === "wait.deadline_expired") {
		const waitId = typeof payload.waitId === "string" ? payload.waitId.trim() : "";
		if (!waitId) return [];
		const res = markWaitFired(waitId, "deadline-expired", agentDir);
		if (!res.fired || !res.wait) return [];
		pi.events.emit(
			BOT_EVENTS.waitTriggered,
			Object.freeze({
				v: 1,
				wait: res.wait,
				topic: "wait.deadline_expired",
				payload,
				...(sessionId ? { sessionId } : {}),
			}),
		);
		return [res.wait];
	}

	if (!isWaitEventTopic(event.topic)) return [];
	const topic = event.topic;

	const armed = listArmedWaits(agentDir);
	const triggered: WaitRecord[] = [];
	for (const wait of armed) {
		if (wait.eventTopic !== topic) continue;
		if (!matchWaitFilter(wait, payload)) continue;
		const res = markWaitFired(wait.id, `event:${topic}`, agentDir);
		if (!res.fired || !res.wait) continue;
		triggered.push(res.wait);
		pi.events.emit(
			BOT_EVENTS.waitTriggered,
			Object.freeze({
				v: 1,
				wait: res.wait,
				topic,
				payload,
				...(sessionId ? { sessionId } : {}),
			}),
		);
	}
	return triggered;
}

export function attachWaitEventListener(pi: ExtensionAPI): void {
	const state = getRuntimeState();
	if (state.waitListenerAttached.has(pi.events)) return;
	state.waitListenerAttached.add(pi.events);

	pi.events.on(BOT_EVENTS.eventEmit, (rawEvent: unknown) => {
		processWaitEvent(pi, rawEvent);
	});
}
