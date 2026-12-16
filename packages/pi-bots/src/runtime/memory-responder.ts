import { botCapabilities } from "../definition.js";
import { type EventBusLike, MEMORY_CONTEXT_BRAND, MEMORY_CONTEXT_TOPIC } from "../events.js";
import type { BotDefinition, BotMemoryAccess, MemoryAccess } from "../types.js";
import { getRuntimeState } from "./state.js";

function clampReviewAccess(raw?: BotMemoryAccess): BotMemoryAccess {
	const clamp = (mode: MemoryAccess | undefined): MemoryAccess => {
		if (mode === "off") return "off";
		return "read";
	};
	return {
		project: clamp(raw?.project),
		global: clamp(raw?.global),
	};
}

function buildMemoryAnswer(botId: string, bot?: BotDefinition): Record<string | symbol, unknown> {
	const isReadOnly = !botCapabilities(botId, bot).exec;
	const access = isReadOnly ? clampReviewAccess(bot?.memoryAccess) : { ...(bot?.memoryAccess ?? {}) };
	return {
		[MEMORY_CONTEXT_BRAND]: true,
		v: 1,
		author: `bot:${botId}`,
		...(bot?.memory ? { defaultLayer: bot.memory } : {}),
		access,
	};
}

/**
 * Attach a single `pi-core:memory.context` responder per `pi.events` bus.
 * Deduplicated via WeakSet so loading both `index.mjs` and `index.readonly.mjs` never replies twice.
 */
export function attachMemoryResponder(events: EventBusLike): () => void {
	const state = getRuntimeState();
	if (state.memoryResponderAttached.has(events)) {
		return () => undefined;
	}
	state.memoryResponderAttached.add(events);
	const unsub = events.on(MEMORY_CONTEXT_TOPIC, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as Record<string, unknown>;
		if (payload.v !== 1 || typeof payload.reply !== "function") return;
		const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
		const runCtx = state.runContexts.get(sessionId);
		if (runCtx) {
			payload.reply(buildMemoryAnswer(runCtx.botId, runCtx.bot));
			return;
		}
		const sessionIdentity = state.sessionIdentities.get(sessionId);
		if (!sessionIdentity) return;
		payload.reply(buildMemoryAnswer(sessionIdentity.botId, sessionIdentity.bot));
	});
	return () => {
		unsub();
		state.memoryResponderAttached.delete(events);
	};
}
