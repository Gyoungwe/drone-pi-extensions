import { readFile } from "node:fs/promises";
import type { BufferedEvent, HostEventFact, InquiryHostEventBuffer } from "./host-topics.js";
import { type InquiryWasmEngine, inquiryBindingPath, parseInquiryBinding } from "./ledger-owner.js";
import type {
	ArtifactRecord,
	AttemptRecord,
	DecisionRecord,
	FindingRecord,
	QuestionRecord,
} from "./models.js";
import type { CallerScope, RootDescription, RuntimePorts, StateReadResult } from "./ports.js";
import { createRuntimeOwners, type RuntimeOwner } from "./runtime-owners.js";
import * as runtimePromotion from "./runtime-promotion.js";
import { createRuntimeRead } from "./runtime-read.js";
import * as runtimeRerun from "./runtime-rerun.js";
import type { ReadInput, WriteInput } from "./runtime-schema.js";
import type { InquiryService } from "./service.js";
import { createInquiryWasmEngine } from "./wasm-storage.js";

export type { RerunExecutorPort } from "./runtime-rerun.js";

export interface InquiryRuntimeContext {
	readonly signal: AbortSignal;
	readonly capabilities: RuntimePorts;
	/** Resolved per call: the harness compute tool when the caller can reach it, otherwise nothing. */
	readonly rerunExecutor?: () => runtimeRerun.RerunExecutorPort | undefined;
	/** Full entry only: harness events projected together with the next ledger write. */
	readonly hostEvents?: InquiryHostEventBuffer;
	/** Committed host-event projections, recorded by the entry with `pi.appendEntry`. */
	readonly onHostFacts?: (projectId: string, facts: readonly HostEventFact[]) => void;
	/** Read-only entry: reopen after another entry changed the binding. */
	readonly followBinding?: boolean;
}
export interface InquiryRuntime {
	read(input: ReadInput): Promise<unknown>;
	write(input: WriteInput, signal: AbortSignal): Promise<unknown>;
	dispose(): Promise<void>;
}
type RecordWrite = Extract<
	WriteInput,
	{ action: "recordArtifact" | "recordFinding" | "recordQuestion" | "recordAttempt" | "recordDecision" }
>;
type DecisionWrite = Extract<
	WriteInput,
	{
		action: "revokeDecision" | "confirmDecision" | "reviewDecisionArtifacts" | "associateDecisionArtifacts";
	}
>;
const authority = "plugin-asserted-or-imported";
const recordActions = new Set<string>([
	"recordArtifact",
	"recordFinding",
	"recordQuestion",
	"recordAttempt",
	"recordDecision",
	"revokeDecision",
	"confirmDecision",
	"reviewDecisionArtifacts",
	"associateDecisionArtifacts",
]);
const isRecordWrite = (input: WriteInput): input is RecordWrite | DecisionWrite =>
	recordActions.has(input.action);

/** Records default to the bound ledger's project, so callers need not repeat it. */
async function applyRecord(service: InquiryService, input: RecordWrite | DecisionWrite) {
	if ("record" in input) {
		const record = { projectId: service.storage.projectId, ...input.record } as never;
		if (input.action === "recordArtifact") await service.recordArtifact(record as ArtifactRecord);
		else if (input.action === "recordFinding") await service.recordFinding(record as FindingRecord);
		else if (input.action === "recordQuestion") await service.recordQuestion(record as QuestionRecord);
		else if (input.action === "recordAttempt") await service.recordAttempt(record as AttemptRecord);
		else await service.recordDecision(record as DecisionRecord);
		return null;
	}
	if (input.action === "associateDecisionArtifacts") {
		await service.associateDecisionArtifacts(input.id, input.artifactIds);
		return null;
	}
	if (input.action === "revokeDecision") return service.revokeDecision(input.id, input.reason);
	if (input.action === "confirmDecision") return service.confirmDecision(input.id, input.reason);
	return service.reviewDecisionArtifacts(input.id, input.reason);
}

function createSerializer(context: InquiryRuntimeContext, stopped: () => boolean) {
	const queues = new Map<string, Promise<void>>();
	const serialize = <T>(workspaceId: string, execute: () => Promise<T>): Promise<T> => {
		const pending = (queues.get(workspaceId) ?? Promise.resolve()).then(() => {
			context.signal.throwIfAborted();
			if (stopped()) throw new Error("Inquiry runtime is stopping");
			return execute();
		});
		queues.set(
			workspaceId,
			pending.then(
				() => undefined,
				() => undefined,
			),
		);
		return pending;
	};
	return { serialize, settle: () => Promise.all(queues.values()) };
}

/** Ledger runtime over storage ports; all data/root/session authority stays in the Node adapter. */
export async function createInquiryRuntimeWithEngine(
	context: InquiryRuntimeContext,
	engine: InquiryWasmEngine,
): Promise<InquiryRuntime> {
	const { capabilities } = context,
		owners = new Map<string, RuntimeOwner>();
	let stopped = false;
	const roots = () => capabilities.call("roots.describe", null) as Promise<readonly RootDescription[]>;
	const caller = () => capabilities.call("caller.scope", null) as Promise<CallerScope>;
	const workspace = (scope: CallerScope) => {
		if (scope.kind === "application") throw new Error("Select an actual workspace/session for Inquiry");
		return scope;
	};
	const selected = (available: readonly RootDescription[], handle: string, kind: RootDescription["kind"]) => {
		const root = available.find((root) => root.handle === handle && root.kind === kind);
		if (!root) throw new Error("Inquiry root was not granted for this activation");
		return root;
	};
	const { serialize, settle } = createSerializer(context, () => stopped);
	const { lookup, inspect, owned } = createRuntimeOwners({
		capabilities,
		owners,
		engine,
		followBinding: context.followBinding,
	});
	const read = createRuntimeRead({
		caller,
		roots,
		workspace,
		selected,
		serialize,
		rerunAvailable: () => context.rerunExecutor?.() !== undefined,
		hostEvents: context.hostEvents,
		lookup,
		inspect,
		owned,
	});
	const bind = createBind({ capabilities, lookup, inspect, owners, selected });
	const write = async (input: WriteInput, signal: AbortSignal) => {
		const executor = runtimeRerun.executorFor(input, context.rerunExecutor?.());
		const scope = await caller();
		if (scope.kind !== "session") throw new Error("Inquiry writes require the actual creator SDK session");
		const available = await roots();
		const active = runtimeRerun.activeRerun(input, owners.get(scope.workspaceId), available);
		if (active && !stopped && !context.signal.aborted && !signal.aborted) return { value: active, authority };
		return serialize(scope.workspaceId, async () => {
			signal.throwIfAborted();
			if (input.action === "bind") return bind(scope, available, input, signal);
			const owner = await owned(scope, available, input.action === "reconcile");
			let value: unknown;
			if (input.action === "reconcile") value = await owner.reconcile(signal);
			else if (input.action === "restoreOriginal") value = await owner.restoreOriginal(signal);
			else if (executor && runtimeRerun.isRerunAction(input))
				value = await runtimeRerun.writeRerun(owner, input, executor, signal);
			else if (input.action === "promoteRun")
				value = await runtimePromotion.promoteRun(owner, available, capabilities, input, signal);
			else if (isRecordWrite(input)) {
				let projected: readonly BufferedEvent[] = [];
				let projectId = "";
				value = await owner.write(
					input.action,
					async (service) => {
						projectId = service.storage.projectId;
						projected = (await context.hostEvents?.project(service)) ?? [];
						return applyRecord(service, input);
					},
					signal,
				);
				const facts = context.hostEvents?.commit(projected) ?? [];
				if (facts.length) context.onHostFacts?.(projectId, facts);
			}
			return { value, authority };
		});
	};
	return {
		read,
		write,
		async dispose() {
			stopped = true;
			await settle();
			const results = await Promise.allSettled([...owners.values()].map((value) => value.owner.dispose()));
			const failures = results.filter((result) => result.status === "rejected");
			owners.clear();
			if (failures.length)
				throw new AggregateError(
					failures.map((result) => result.reason),
					"Inquiry owners could not close; retain writer leases",
				);
		},
	};
}

function createBind({
	capabilities,
	lookup,
	inspect,
	owners,
	selected,
}: Pick<ReturnType<typeof createRuntimeOwners>, "lookup" | "inspect"> & {
	capabilities: RuntimePorts;
	owners: Map<string, RuntimeOwner>;
	selected(
		available: readonly RootDescription[],
		handle: string,
		kind: RootDescription["kind"],
	): RootDescription;
}) {
	return async (
		scope: Extract<CallerScope, { kind: "session" }>,
		available: readonly RootDescription[],
		input: Extract<WriteInput, { action: "bind" }>,
		signal: AbortSignal,
	) => {
		const root = selected(available, input.root, "binary-state"),
			metadataRoot = selected(available, input.metadataRoot, "state");
		if (root.path !== metadataRoot.path)
			throw new Error(
				"Inquiry JSON metadata and binary roots must select the same original ledger directory",
			);
		const existing = await lookup(scope, available);
		if (existing) {
			if (existing.value.binaryPath !== root.path || existing.root !== metadataRoot.handle)
				throw new Error("Inquiry is already bound to another directory");
			return { bound: true, projectId: existing.value.projectId };
		}
		await capabilities.call("state.reserve", { root: root.handle, path: "" }, signal);
		await capabilities.call("state.reserve", { root: metadataRoot.handle, path: "" }, signal);
		if (owners.has(scope.workspaceId))
			throw new Error("Active Inquiry binding disappeared; explicit recovery is required");
		const { raw, metadata } = await inspect(root);
		if (raw.kind === "value" && !input.acknowledgeExistingData)
			throw new Error("Existing SQLite data requires explicit acknowledgment");
		const path = inquiryBindingPath();
		const previous = (await capabilities.call("state.readJson", {
			root: metadataRoot.handle,
			path,
		})) as StateReadResult;
		if (previous.kind !== "missing") throw new Error("Inquiry binding appeared during adoption");
		const value = {
			schemaVersion: 1 as const,
			workspaceId: scope.workspaceId,
			projectId: metadata?.projectId ?? scope.workspaceId,
			binaryPath: root.path,
			originalVersion: raw.version,
			headVersion: raw.version,
			backupVersion: null,
			intent: null,
		};
		const stored = (await capabilities.call(
			"state.writeJson",
			{ root: metadataRoot.handle, path, value, expectedVersion: null },
			signal,
		)) as StateReadResult;
		if (!parseInquiryBinding(stored, scope.workspaceId)) throw new Error("Inquiry binding did not read back");
		return { bound: true, projectId: value.projectId, existingData: raw.kind === "value" };
	};
}

export async function createInquiryRuntime(context: InquiryRuntimeContext): Promise<InquiryRuntime> {
	return createInquiryRuntimeWithEngine(
		context,
		await createInquiryWasmEngine(await readFile(new URL("./sql-wasm.wasm", import.meta.url))),
	);
}
