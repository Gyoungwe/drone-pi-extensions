import { BOT_EVENTS, type EventBusLike, requestSingle } from "../events.js";
import { findLatestReviewHandoff, verifyHandoffFiles } from "../store/handoffs.js";
import type { HandoffQueryResult } from "../types.js";
import { getRuntimeState } from "./state.js";

async function resolveHandoffQuery(
	events: EventBusLike,
	query: { filePath?: string; runId?: string; agentDir?: string },
): Promise<HandoffQueryResult> {
	const handoff = findLatestReviewHandoff(
		{
			...(query.filePath ? { filePath: query.filePath } : {}),
			...(query.runId ? { runId: query.runId } : {}),
		},
		query.agentDir,
	);
	if (!handoff) {
		return {
			found: false,
			signed: false,
			filesUnchanged: false,
			changedFiles: [],
			note: "No completed review handoff found.",
		};
	}

	const { filesUnchanged, changedFiles } = verifyHandoffFiles(handoff);
	if (handoff.signed && handoff.signature) {
		const verifyReply = await requestSingle<{ valid?: boolean; reason?: string }>(
			events,
			BOT_EVENTS.handoffVerify,
			{
				handoffId: handoff.id,
				runId: handoff.runId,
				signature: handoff.signature,
				signatureKeyId: handoff.signatureKeyId,
				payload: {
					id: handoff.id,
					runId: handoff.runId,
					botId: handoff.botId,
					verdict: handoff.verdict,
					reviewedFiles: handoff.reviewedFiles,
				},
			},
		);
		if (verifyReply.claimed) {
			return {
				found: true,
				handoff,
				signed: true,
				signatureValid: verifyReply.value?.valid === true,
				filesUnchanged,
				changedFiles,
				...(verifyReply.value?.reason ? { note: verifyReply.value.reason } : {}),
			};
		}
		return {
			found: true,
			handoff,
			signed: false,
			filesUnchanged,
			changedFiles,
			note: "未签名（无宿主签名校验器）",
		};
	}

	return {
		found: true,
		handoff,
		signed: false,
		filesUnchanged,
		changedFiles,
		note: handoff.verdict === "pass" && filesUnchanged ? "未签名" : undefined,
	};
}

/**
 * Attach a single `pi-bots:handoff.query/v1` responder per `pi.events` bus.
 */
export function attachHandoffQueryResponder(events: EventBusLike, agentDir?: string): () => void {
	const state = getRuntimeState();
	if (state.handoffQueryAttached.has(events)) {
		return () => undefined;
	}
	state.handoffQueryAttached.add(events);
	const unsub = events.on(BOT_EVENTS.handoffQuery, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as Record<string, unknown>;
		if (payload.v !== 1 || typeof payload.reply !== "function") return;
		const filePath = typeof payload.filePath === "string" ? payload.filePath : undefined;
		const runId = typeof payload.runId === "string" ? payload.runId : undefined;
		const overrideDir = typeof payload.agentDir === "string" ? payload.agentDir : agentDir;
		payload.reply(resolveHandoffQuery(events, { filePath, runId, agentDir: overrideDir }));
	});
	return () => {
		unsub();
		state.handoffQueryAttached.delete(events);
	};
}
