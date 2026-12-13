import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BOT_EVENTS, requestSingle } from "../events.js";
import { getPiBotsPaths } from "../paths.js";
import { listHandoffs, readHandoff, recordCandidateDecision } from "../store/handoffs.js";
import type { HandoffCandidate, HandoffRecord } from "../types.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

interface CandidateOutcome {
	handoffId: string;
	candidateId: string;
	title: string;
	status: "adopted" | "rejected" | "error";
	message?: string;
}

function loadTargetHandoffs(runId?: string, handoffId?: string): HandoffRecord[] {
	const agentDir = getPiBotsPaths().agentDir;
	if (handoffId) {
		const found = readHandoff(handoffId, agentDir);
		return found ? [found] : [];
	}
	if (runId) return listHandoffs({ runId }, agentDir);
	return [];
}

function formatCandidateList(handoffs: HandoffRecord[]): string {
	const lines: string[] = [];
	for (const ho of handoffs) {
		for (const cand of ho.candidates) {
			lines.push(`- [${cand.status}] (${cand.kind}) ${cand.title} — ${cand.summary} (id: ${cand.id})`);
		}
	}
	return lines.length > 0 ? lines.join("\n") : "No candidates found.";
}

async function processCandidate(options: {
	pi: ExtensionAPI;
	handoff: HandoffRecord;
	candidate: HandoffCandidate;
	confirm: (title: string, message: string) => Promise<boolean>;
	agentDir: string;
}): Promise<CandidateOutcome> {
	const { pi, handoff, candidate, confirm, agentDir } = options;
	const accepted = await confirm(
		`Adopt candidate "${candidate.title}" (${candidate.kind})?`,
		candidate.summary,
	);
	if (!accepted) {
		recordCandidateDecision(handoff.id, candidate.id, "rejected", "Rejected by user", agentDir);
		return { handoffId: handoff.id, candidateId: candidate.id, title: candidate.title, status: "rejected" };
	}

	const adoptReply = await requestSingle<{ adopted?: boolean; message?: string }>(
		pi.events,
		BOT_EVENTS.candidateAdopt,
		{
			handoffId: handoff.id,
			runId: handoff.runId,
			candidate,
		},
	);
	if (!adoptReply.claimed) {
		throw new Error(
			`No handler claimed ${BOT_EVENTS.candidateAdopt} for candidate "${candidate.title}" (kind: ${candidate.kind}).`,
		);
	}
	if (adoptReply.value?.adopted !== true) {
		throw new Error(adoptReply.value?.message ?? `Candidate "${candidate.title}" adoption failed.`);
	}
	recordCandidateDecision(
		handoff.id,
		candidate.id,
		"adopted",
		adoptReply.value.message ?? "Adopted",
		agentDir,
	);
	return {
		handoffId: handoff.id,
		candidateId: candidate.id,
		title: candidate.title,
		status: "adopted",
		message: adoptReply.value.message,
	};
}

export function makeHandoffCandidatesTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "handoff_candidates",
		label: "Bots · handoff candidates",
		description:
			"List or interactively confirm and adopt candidate entries from a bot handoff report.（查看采纳交接候选条目）",
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		parameters: {
			type: "object",
			properties: {
				runId: { type: "string" },
				handoffId: { type: "string" },
				action: { type: "string", enum: ["list", "review"] },
			},
			additionalProperties: false,
		},
		execute: async (_id, rawParams, _signal, _update, ctx) => {
			const params = (rawParams ?? {}) as { runId?: string; handoffId?: string; action?: string };
			const handoffs = loadTargetHandoffs(params.runId, params.handoffId);
			const action = params.action ?? "list";

			if (action === "list") {
				const candidates = handoffs.flatMap((ho) =>
					ho.candidates.map((cand) => ({ handoffId: ho.id, ...cand })),
				);
				return {
					content: [{ type: "text", text: formatCandidateList(handoffs) }],
					details: { v: 1, action: "list", count: candidates.length, candidates },
				};
			}

			if (!ctx.hasUI) {
				throw new Error("Interactive UI is required to confirm handoff candidates.");
			}

			const agentDir = getPiBotsPaths().agentDir;
			const outcomes: CandidateOutcome[] = [];
			for (const handoff of handoffs) {
				for (const candidate of handoff.candidates) {
					if (candidate.status !== "pending") continue;
					const outcome = await processCandidate({
						pi,
						handoff,
						candidate,
						confirm: (title, msg) => ctx.ui.confirm(title, msg),
						agentDir,
					});
					outcomes.push(outcome);
				}
			}

			return {
				content: [
					{
						type: "text",
						text:
							outcomes.length > 0
								? outcomes.map((o) => `${o.title}: ${o.status}`).join("\n")
								: "No pending candidates to review.",
					},
				],
				details: { v: 1, action: "review", outcomes },
			};
		},
	};
}
