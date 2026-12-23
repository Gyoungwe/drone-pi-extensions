import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canonicalizePathSync, isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { botCapabilities } from "../definition.js";
import { listRunRecords, readRunRecord } from "../store/runs.js";
import type { RunRecord } from "../types.js";
import { mergeTaint, type Provenance } from "../types-envelope.js";
import {
	maybeRequestBudgetExtension,
	resolveEffectiveMaxTokens,
	resolveEffectiveRunBudget,
} from "./budget-guard.js";
import type { DispatchLookup } from "./dispatch-coordinator.js";
import { type DispatchChildInput, prepareDispatch } from "./dispatch-plan.js";
import { isAgentDirWriteBlocked, isReviewWriteBlocked } from "./guards.js";
import { getOrCreateRootCounters, getRuntimeState } from "./state.js";

const attachedExtensions = new WeakSet<ExtensionAPI>();

export function caller(sessionId: string) {
	const state = getRuntimeState();
	const run = state.runContexts.get(sessionId);
	const identity = run ?? state.sessionIdentities.get(sessionId);
	const id = identity?.botId ?? "main";
	return { id, run, ...botCapabilities(id, identity?.bot) };
}

export function owns(ctx: ExtensionContext, record: RunRecord, query: DispatchLookup = {}) {
	const parent = ctx.sessionManager.getSessionId();
	const { id, run } = caller(parent);
	return Boolean(
		parent &&
			parent === record.parentSessionId &&
			record.from === id &&
			record.parentRunId === run?.runId &&
			canonicalizePathSync(ctx.cwd) === canonicalizePathSync(record.workspace ?? record.cwd) &&
			record.sessionId &&
			record.runId &&
			record.dispatchId &&
			record.attemptId &&
			(query.runId === undefined || record.runId === query.runId) &&
			(query.dispatchId === undefined || record.dispatchId === query.dispatchId) &&
			(query.sessionId === undefined || record.sessionId === query.sessionId) &&
			(query.attemptId === undefined || record.attemptId === query.attemptId),
	);
}

export function authorize(ctx: ExtensionContext, record: RunRecord | undefined, query: DispatchLookup = {}) {
	if (!record || !owns(ctx, record, query)) {
		throw new Error("Blocked: child owned by another parent session or mismatched dispatch.");
	}
	return record;
}

export type DispatchInput = DispatchChildInput & Provenance & { parkAfterMs?: number };

const hasTaint = (src?: { readonly tainted?: boolean; readonly taintSources?: readonly string[] }): boolean =>
	Boolean(src?.tainted || (src?.taintSources?.length ?? 0) > 0);

const toProvenanceTaint = (src?: {
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
}): Provenance | undefined =>
	src && hasTaint(src)
		? { tainted: true, ...(src.taintSources?.length ? { taintSources: [...src.taintSources] } : {}) }
		: undefined;

export function prepareOwned(input: DispatchInput) {
	const workspace = canonicalizePathSync(input.ctx.cwd);
	const cwd = canonicalizePathSync(resolve(workspace, input.cwd ?? "."));
	if (cwd !== workspace && !isPathWithin(cwd, workspace)) {
		throw new Error("Child cwd outside parent workspace.");
	}
	const parent = input.ctx.sessionManager.getSessionId();
	const { id, run } = caller(parent);
	const parentIdentity = getRuntimeState().sessionIdentities.get(parent);
	const parentTaint = toProvenanceTaint(parentIdentity);
	const parentTainted = hasTaint(input) || hasTaint(run) || hasTaint(parentIdentity);
	const prior =
		input.continueRunId || input.sessionId || input.resumeSessionFile
			? authorize(
					input.ctx,
					input.continueRunId
						? readRunRecord(input.continueRunId)
						: listRunRecords().find((record) =>
								input.sessionId
									? record.sessionId === input.sessionId
									: record.sessionFile === input.resumeSessionFile,
							),
					{ sessionId: input.sessionId },
				)
			: undefined;
	if (
		prior &&
		(prior.to !== input.targetBot.id ||
			(input.resumeSessionFile && prior.sessionFile !== input.resumeSessionFile))
	) {
		throw new Error("Invalid child resume target.");
	}
	const rootRunId =
		run?.rootRunId ??
		prior?.rootRunId ??
		input.rootRunId ??
		`root-${createHash("sha256")
			.update(JSON.stringify([workspace, parent, id]))
			.digest("hex")}`;
	const prepared = prepareDispatch({ ...input, cwd, rootRunId });
	const metadata = {
		workspace,
		attemptId: randomUUID(),
		generation: 1,
		...mergeTaint(input, run, parentTaint, prior),
	};
	for (const target of [prepared.runRecord, prepared.runCtx, prepared.baseDetails]) {
		Object.assign(target, metadata);
	}
	if (parentTainted) prepared.runCtx.parentTainted = true;
	return prepared;
}

export async function prepareOwnedWithBudgetExtension(input: DispatchInput) {
	try {
		return prepareOwned(input);
	} catch (error) {
		if (!(error instanceof Error) || !/Token budget exceeded/i.test(error.message)) throw error;
		const sessionId = input.ctx.sessionManager.getSessionId();
		const { id, run, exec, egress } = caller(sessionId);
		const identity = getRuntimeState().sessionIdentities.get(sessionId);
		const isTainted = hasTaint(input) || hasTaint(run) || hasTaint(identity);
		if (!sessionId || run || identity?.isChild || !exec || !egress || isTainted) throw error;
		const workspace = canonicalizePathSync(input.ctx.cwd);
		const rootRunId =
			input.rootRunId ??
			`root-${createHash("sha256")
				.update(JSON.stringify([workspace, sessionId, id]))
				.digest("hex")}`;
		const counters = getOrCreateRootCounters(rootRunId);
		const baseBudget = resolveEffectiveRunBudget(input.budget, undefined);
		const limitTokens = resolveEffectiveMaxTokens(baseBudget.maxTokens, counters, sessionId);
		const extended = await maybeRequestBudgetExtension({
			pi: input.pi,
			sessionId,
			rootRunId,
			planId: input.planId ?? counters.planId,
			usedTokens: counters.totalTokens,
			limitTokens,
		});
		if (!extended) throw error;
		return prepareOwned(input);
	}
}

export function attachCapabilities(pi: ExtensionAPI) {
	if (attachedExtensions.has(pi)) return;
	attachedExtensions.add(pi);
	pi.on("tool_call", (event, ctx) => {
		const agentBlock = isAgentDirWriteBlocked(event.toolName, event.input, ctx.cwd);
		if (agentBlock) return { block: true, reason: agentBlock };
		const caps = caller(ctx.sessionManager.getSessionId());
		if (caps.exec && caps.egress) return undefined;
		if (caps.run?.bot.sourceKind === "ephemeral" && event.toolName === "research_plan") return undefined;
		const reason = isReviewWriteBlocked(event.toolName, pi.getAllTools(), caps);
		if (reason) return { block: true, reason };
		return undefined;
	});
}

export function nativeModel(ctx: ExtensionContext, model?: string) {
	if (!model) return undefined;
	const allModels = ctx.modelRegistry?.getAll?.() ?? [];
	const matches = allModels.filter(
		(entry) => entry.id === model || `${entry.provider}/${entry.id}` === model,
	);
	if (matches.length !== 1) throw new Error(`Unknown or ambiguous bot model: ${model}`);
	return matches[0];
}
