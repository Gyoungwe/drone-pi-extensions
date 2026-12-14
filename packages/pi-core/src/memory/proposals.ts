import type { MemoryLayer } from "./locations.js";
import { openMemoryLayer, USER_AUTHOR } from "./store.js";

export const MEMORY_PROPOSAL_ENTRY = "pi-core.memory-proposal.v1" as const;
export const MEMORY_RESOLUTION_ENTRY = "pi-core.memory-resolution.v1" as const;
export const FASTBRAIN_DECIDE_TOPIC = "pi-fastbrain:decide/v1" as const;
export const FASTBRAIN_OUTCOME_TOPIC = "pi-fastbrain:outcome/v1" as const;
export const MEMORY_WRITE_GATE_QUESTION = "memory-write-gate.v1" as const;

export interface PendingMemoryProposal {
	readonly traceId: string;
	readonly gateTraceId?: string;
	readonly name: string;
	readonly body: string;
	readonly basis?: "user-stated";
	readonly userQuote?: string;
}

export interface MemoryProposalResolutionEntry {
	readonly v: 1;
	readonly traceId: string;
	readonly choice: MemoryLayer | "discard";
	readonly gateTraceId?: string;
}

export interface ResolveMemoryProposalInput {
	readonly proposal: PendingMemoryProposal;
	readonly choice: MemoryLayer | "discard";
	readonly projectPath: string;
	readonly globalDir?: string | null;
	readonly editedName?: string;
	readonly editedBody?: string;
	readonly events?: { emit(topic: string, payload: unknown): void };
	readonly appendResolution?: (entry: MemoryProposalResolutionEntry) => void;
}

export interface ResolveMemoryProposalResult {
	readonly traceId: string;
	readonly choice: MemoryLayer | "discard";
	readonly gateTraceId?: string;
	readonly userAction: "accepted" | "edited" | "rejected";
	readonly outcomeEmitted: boolean;
	readonly saved?: {
		readonly layer: MemoryLayer;
		readonly file: string;
		readonly revisionId: number;
	};
}

interface BranchEntryLike {
	readonly type?: string;
	readonly customType?: string;
	readonly data?: unknown;
}

function trimNonEmpty(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Return all unresolved memory proposals in the current session branch (newest first). */
export function listPendingMemoryProposals(branch: readonly BranchEntryLike[]): PendingMemoryProposal[] {
	const done = new Set<string>();
	const seen = new Set<string>();
	const items: PendingMemoryProposal[] = [];
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const entry = branch[i];
		if (entry?.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
		const data = entry.data as Record<string, unknown>;
		const traceId = trimNonEmpty(data.traceId);
		if (!traceId) continue;
		if (entry.customType === MEMORY_RESOLUTION_ENTRY) {
			done.add(traceId);
			continue;
		}
		if (entry.customType !== MEMORY_PROPOSAL_ENTRY || done.has(traceId) || seen.has(traceId)) continue;
		const name = trimNonEmpty(data.suggestedTitle);
		const body = trimNonEmpty(data.suggestedContent);
		if (!name || !body) continue;
		seen.add(traceId);
		const gateTraceId = trimNonEmpty(data.gateTraceId);
		const userQuote = trimNonEmpty(data.userQuote);
		const basis = data.basis === "user-stated" ? "user-stated" : undefined;
		items.push({
			traceId,
			...(gateTraceId ? { gateTraceId } : {}),
			name,
			body,
			...(basis ? { basis } : {}),
			...(userQuote ? { userQuote } : {}),
		});
	}
	return items;
}

/**
 * Single authoritative resolution path shared by `/memory-review` and host UIs (e.g. Drone NSH).
 * Saves to the chosen memory layer with read-back verification, appends the resolution entry,
 * and emits `pi-fastbrain:outcome/v1` only when a genuine `gateTraceId` is present.
 */
export function resolveMemoryProposal(input: ResolveMemoryProposalInput): ResolveMemoryProposalResult {
	const { proposal, choice } = input;
	const gateTraceId = trimNonEmpty(proposal.gateTraceId);
	let saved: ResolveMemoryProposalResult["saved"];
	let userAction: ResolveMemoryProposalResult["userAction"] = "rejected";

	if (choice === "project" || choice === "global") {
		const finalName = input.editedName !== undefined ? input.editedName.trim() : proposal.name;
		const finalBody = input.editedBody !== undefined ? input.editedBody.trim() : proposal.body;
		if (!finalName || !finalBody) throw new Error("name and body are required");
		const store = openMemoryLayer({
			layer: choice,
			projectPath: input.projectPath,
			globalDir: input.globalDir,
		});
		const change = store.save(USER_AUTHOR, { type: "project", name: finalName, body: finalBody });
		const verified = store.read(change.file);
		if (verified?.body !== finalBody || verified.name !== finalName) {
			throw new Error("Memory read-back mismatch");
		}
		saved = { layer: choice, file: change.file, revisionId: change.revisionId };
		const edited = finalName !== proposal.name || finalBody !== proposal.body;
		userAction = edited ? "edited" : "accepted";
	} else if (choice !== "discard") {
		throw new Error(`Unsupported memory proposal choice: ${String(choice)}`);
	}

	input.appendResolution?.({
		v: 1,
		traceId: proposal.traceId,
		choice,
		...(gateTraceId ? { gateTraceId } : {}),
	});

	let outcomeEmitted = false;
	if (gateTraceId && input.events) {
		input.events.emit(FASTBRAIN_OUTCOME_TOPIC, {
			v: 1,
			question: MEMORY_WRITE_GATE_QUESTION,
			traceId: gateTraceId,
			userAction,
		});
		outcomeEmitted = true;
	}

	return {
		traceId: proposal.traceId,
		choice,
		...(gateTraceId ? { gateTraceId } : {}),
		userAction,
		outcomeEmitted,
		...(saved ? { saved } : {}),
	};
}
