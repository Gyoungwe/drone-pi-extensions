import { win32 } from "node:path";
import { canonicalizePathSync, canonicalWorkspaceId } from "@gyoungwe/node-runtime/path-safety";
import { isValidMemoryHost, type MemoryType } from "./entries.js";
import { assertSafeProjectMemoryPaths } from "./files.js";
import type { MemoryLayer } from "./locations.js";
import { withMemoryDirLock } from "./lock.js";
import {
	buildProposalResolutionKey,
	findResolvedProposalRecord,
	isMemoryLayer,
	isMemoryType,
	recordResolvedProposal,
} from "./proposal-meta.js";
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
	/** `ask-user-confirmed` = the user picked this in a structured `ask_user` question (deterministic). */
	readonly basis?: MemoryProposalBasis;
	readonly userQuote?: string;
	readonly suggestedType?: MemoryType;
	readonly suggestedLayer?: MemoryLayer;
	readonly resolutionKey?: string;
	/** The session the proposal came from. */
	readonly sourceSessionId?: string;
	/** Absolute project path the proposal came from; a project-layer accept must target exactly it. */
	readonly sourceProjectCwd?: string;
	/** `reference` only: SSH host alias the pointer applies to. */
	readonly host?: string;
}

export type MemoryProposalBasis = "user-stated" | "ask-user-confirmed";
export const MAX_USER_QUOTE_CHARS = 500;

export interface MemoryProposalResolutionEntry {
	readonly v: 1;
	readonly traceId: string;
	readonly choice: MemoryLayer | "discard";
	readonly gateTraceId?: string;
	readonly resolutionKey?: string;
}

export interface ResolveMemoryProposalInput {
	readonly proposal: PendingMemoryProposal;
	readonly choice: MemoryLayer | "discard";
	readonly projectPath: string;
	readonly globalDir?: string | null;
	readonly type?: MemoryType;
	readonly editedName?: string;
	readonly editedBody?: string;
	readonly resolvedIdempotencyKeys?: ReadonlySet<string> | readonly string[];
	readonly events?: { emit(topic: string, payload: unknown): void };
	readonly appendResolution?: (entry: MemoryProposalResolutionEntry) => void;
}

export interface ResolveMemoryProposalResult {
	readonly traceId: string;
	readonly choice: MemoryLayer | "discard";
	readonly gateTraceId?: string;
	readonly resolutionKey: string;
	readonly idempotent?: boolean;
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

function toKeySet(keys: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> {
	if (!keys) return new Set();
	return keys instanceof Set ? keys : new Set(keys);
}

/** Return all resolution idempotency keys already recorded in the current session branch. */
export function listResolvedIdempotencyKeys(branch: readonly BranchEntryLike[]): Set<string> {
	const keys = new Set<string>();
	for (const entry of branch) {
		if (entry?.type !== "custom" || entry.customType !== MEMORY_RESOLUTION_ENTRY) continue;
		if (!entry.data || typeof entry.data !== "object") continue;
		const key = trimNonEmpty((entry.data as Record<string, unknown>).resolutionKey);
		if (key) keys.add(key);
	}
	return keys;
}

/** Return all unresolved memory proposals in the current session branch (newest first). */
export function listPendingMemoryProposals(branch: readonly BranchEntryLike[]): PendingMemoryProposal[] {
	const done = new Set<string>();
	const doneKeys = new Set<string>();
	const seen = new Set<string>();
	const items: PendingMemoryProposal[] = [];
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const entry = branch[i];
		if (entry?.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
		const data = entry.data as Record<string, unknown>;
		const traceId = trimNonEmpty(data.traceId);
		if (!traceId) continue;
		const resolutionKey = trimNonEmpty(data.resolutionKey);
		if (entry.customType === MEMORY_RESOLUTION_ENTRY) {
			done.add(traceId);
			if (resolutionKey) doneKeys.add(resolutionKey);
			continue;
		}
		if (entry.customType !== MEMORY_PROPOSAL_ENTRY || done.has(traceId) || seen.has(traceId)) continue;
		if (resolutionKey && doneKeys.has(resolutionKey)) continue;
		const name = trimNonEmpty(data.suggestedTitle);
		const body = trimNonEmpty(data.suggestedContent);
		if (!name || !body) continue;
		seen.add(traceId);
		const gateTraceId = trimNonEmpty(data.gateTraceId);
		const userQuote = trimNonEmpty(data.userQuote)?.slice(0, MAX_USER_QUOTE_CHARS);
		const basis = isBasis(data.basis) ? data.basis : undefined;
		const sourceSessionId = trimNonEmpty(data.sourceSessionId);
		const sourceProjectCwd = absolutePath(data.sourceProjectCwd);
		const host =
			suggestedTypeOf(data) === "reference" && isValidMemoryHost(data.host) ? data.host : undefined;
		const suggestedType = isMemoryType(data.suggestedType) ? data.suggestedType : undefined;
		const suggestedLayer = isMemoryLayer(data.suggestedLayer) ? data.suggestedLayer : undefined;
		items.push({
			traceId,
			...(gateTraceId ? { gateTraceId } : {}),
			name,
			body,
			...(basis ? { basis } : {}),
			...(userQuote ? { userQuote } : {}),
			...(suggestedType ? { suggestedType } : {}),
			...(suggestedLayer ? { suggestedLayer } : {}),
			...(resolutionKey ? { resolutionKey } : {}),
			...(sourceSessionId ? { sourceSessionId } : {}),
			...(sourceProjectCwd ? { sourceProjectCwd } : {}),
			...(host ? { host } : {}),
		});
	}
	return items;
}

const isBasis = (value: unknown): value is MemoryProposalBasis =>
	value === "user-stated" || value === "ask-user-confirmed";

const suggestedTypeOf = (data: Record<string, unknown>) =>
	isMemoryType(data.suggestedType) ? data.suggestedType : undefined;

function isWindowsPath(path: string): boolean {
	return /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith("\\\\");
}

function absolutePath(value: unknown): string | undefined {
	const path = trimNonEmpty(value);
	if (!path || path.includes("\0") || !(path.startsWith("/") || isWindowsPath(path))) return undefined;
	return path;
}

function normalizeProjectPath(raw: string): string | null {
	const path = trimNonEmpty(raw);
	if (!path || path.includes("\0")) return null;
	if (isWindowsPath(path)) {
		if (process.platform === "win32") {
			try {
				return win32.resolve(canonicalizePathSync(path)).toLowerCase();
			} catch {
				return win32.resolve(path).toLowerCase();
			}
		}
		return win32.resolve(path).toLowerCase();
	}
	if (!path.startsWith("/")) return null;
	try {
		return canonicalWorkspaceId(canonicalizePathSync(path));
	} catch {
		return null;
	}
}

/** Error carrying a stable `code` that hosts map onto their own error envelopes. */
export class MemoryProposalError extends Error {
	constructor(
		readonly code: "SOURCE_PROJECT_MISMATCH" | "PROPOSAL_REJECTED",
		message: string,
	) {
		super(message);
		this.name = "MemoryProposalError";
	}
}

function assertSourceProject(proposal: PendingMemoryProposal, projectPath: string): void {
	if (proposal.sourceProjectCwd === undefined) return;
	const source = normalizeProjectPath(proposal.sourceProjectCwd);
	const target = normalizeProjectPath(projectPath);
	if (source && target && source === target) return;
	throw new MemoryProposalError(
		"SOURCE_PROJECT_MISMATCH",
		`memory proposal ${proposal.traceId} came from ${proposal.sourceProjectCwd}; refusing to save it into ${projectPath}`,
	);
}

const normalizeName = (s: string) => s.replaceAll(/\s+/gu, " ").trim();
const normalizeBody = (s: string) => s.replaceAll(/\r\n?/gu, "\n").trim();

function saveProposalIdempotently(
	input: ResolveMemoryProposalInput,
	choice: MemoryLayer,
	resolutionKey: string,
	resolvedType: MemoryType,
): {
	readonly saved: NonNullable<ResolveMemoryProposalResult["saved"]>;
	readonly userAction: "accepted" | "edited";
	readonly idempotent: boolean;
} {
	const { proposal } = input;
	const rawName = (input.editedName !== undefined ? input.editedName : proposal.name).trim();
	const rawBody = (input.editedBody !== undefined ? input.editedBody : proposal.body).trim();
	const finalName = normalizeName(rawName);
	const finalBody = normalizeBody(rawBody);
	if (!finalName || !finalBody) throw new Error("name and body are required");
	const edited = finalName !== normalizeName(proposal.name) || finalBody !== normalizeBody(proposal.body);
	const store = openMemoryLayer({
		layer: choice,
		projectPath: input.projectPath,
		globalDir: input.globalDir,
	});
	if (choice === "project") assertSafeProjectMemoryPaths(input.projectPath);
	return withMemoryDirLock(store.dir, () => {
		const prior = findResolvedProposalRecord(store.dir, resolutionKey);
		if (prior) {
			const sameTrace = prior.traceId === proposal.traceId;
			if (sameTrace || (!edited && store.read(prior.file) !== null)) {
				return {
					saved: { layer: prior.layer, file: prior.file, revisionId: prior.revisionId },
					userAction: prior.userAction,
					idempotent: true,
				};
			}
		}
		const host = resolvedType === "reference" && isValidMemoryHost(proposal.host) ? proposal.host : undefined;
		const change = store.save(USER_AUTHOR, {
			type: resolvedType,
			name: rawName,
			body: rawBody,
			...(host ? { host } : {}),
		});
		const verified = store.read(change.file);
		if (verified?.body !== finalBody || verified.name !== finalName) {
			try {
				store.undo(USER_AUTHOR, change.revisionId);
			} catch {
				// Best-effort rollback on read-back mismatch.
			}
			throw new Error("Memory read-back mismatch");
		}
		const userAction: "accepted" | "edited" = edited ? "edited" : "accepted";
		recordResolvedProposal(store.dir, {
			key: resolutionKey,
			traceId: proposal.traceId,
			layer: choice,
			file: change.file,
			revisionId: change.revisionId,
			userAction,
			resolvedAt: new Date().toISOString(),
		});
		return {
			saved: { layer: choice, file: change.file, revisionId: change.revisionId },
			userAction,
			idempotent: false,
		};
	});
}

function buildIdempotentResult(
	proposal: PendingMemoryProposal,
	choice: MemoryLayer | "discard",
	resolutionKey: string,
	gateTraceId: string | undefined,
	userAction: ResolveMemoryProposalResult["userAction"],
	saved?: ResolveMemoryProposalResult["saved"],
): ResolveMemoryProposalResult {
	return {
		traceId: proposal.traceId,
		choice,
		...(gateTraceId ? { gateTraceId } : {}),
		resolutionKey,
		idempotent: true,
		userAction,
		outcomeEmitted: false,
		...(saved ? { saved } : {}),
	};
}

/**
 * Single authoritative resolution path shared by `/memory-review` and host UIs (e.g. Drone NSH).
 * Saves at most once per `resolutionKey` under the layer directory lock, appends the resolution
 * entry, and emits `pi-fastbrain:outcome/v1` only when a genuine `gateTraceId` is present.
 */
export function resolveMemoryProposal(input: ResolveMemoryProposalInput): ResolveMemoryProposalResult {
	const { proposal, choice } = input;
	if (choice !== "project" && choice !== "global" && choice !== "discard") {
		throw new Error(`Unsupported memory proposal choice: ${String(choice)}`);
	}
	if (choice === "project") assertSourceProject(proposal, input.projectPath);
	const gateTraceId = trimNonEmpty(proposal.gateTraceId);
	const resolvedType: MemoryType =
		input.type && isMemoryType(input.type) ? input.type : (proposal.suggestedType ?? "project");
	const resolutionKey =
		trimNonEmpty(proposal.resolutionKey) ??
		buildProposalResolutionKey({
			traceId: proposal.traceId,
			name: proposal.name,
			body: proposal.body,
			type: resolvedType,
			layer: choice,
		});
	if (toKeySet(input.resolvedIdempotencyKeys).has(resolutionKey)) {
		return buildIdempotentResult(
			proposal,
			choice,
			resolutionKey,
			gateTraceId,
			choice === "discard" ? "rejected" : "accepted",
		);
	}
	let saved: ResolveMemoryProposalResult["saved"];
	let userAction: ResolveMemoryProposalResult["userAction"] = "rejected";
	if (choice === "project" || choice === "global") {
		const res = saveProposalIdempotently(input, choice, resolutionKey, resolvedType);
		if (res.idempotent) {
			return buildIdempotentResult(proposal, choice, resolutionKey, gateTraceId, res.userAction, res.saved);
		}
		saved = res.saved;
		userAction = res.userAction;
	}
	input.appendResolution?.({
		v: 1,
		traceId: proposal.traceId,
		choice,
		resolutionKey,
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
		resolutionKey,
		userAction,
		outcomeEmitted,
		...(saved ? { saved } : {}),
	};
}
