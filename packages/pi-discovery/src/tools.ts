import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { DiscoveryLedgerInput } from "./domain/index.js";
import { HANDLE, type NativeHost } from "./native-host.js";
import type { JournalName } from "./native-records.js";
import type { DiscoveryRuntime } from "./runtime.js";
import type { RuntimePorts } from "./runtime-ports.js";
import {
	bindingSchema,
	emptySchema,
	inquirySchema,
	kernelExecuteSchema,
	kernelIdSchema,
	kernelSchema,
	planSchema,
	recordsSchema,
	requestSchema,
} from "./runtime-schemas.js";
import type { createWorkspaceAccess } from "./runtime-workspace.js";
import { listRecords, readOverview } from "./runtime-workspace.js";

export const namespace = {
	name: "domain.data-compute",
	description:
		"Data and compute pipelines: discovery journals, exploration plans and creator-owned logical kernels for sandboxed Python/R runs",
};
type Run = NativeHost["run"];
const result = (value: unknown) => {
	const details = { v: 1, ...(value as Record<string, unknown>) };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
};
const readOnly = { readOnlyHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
type Spec = Omit<ToolDefinition, "execute" | "namespace" | "exposure"> & {
	invoke(input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
};

function define(spec: Spec, run: Run, before?: (context: ExtensionToolContext) => void): ToolDefinition {
	const { invoke, ...definition } = spec;
	return {
		...definition,
		namespace,
		exposure: "deferred",
		async execute(_id, params: Record<string, unknown>, signal, _update, context) {
			before?.(context);
			return result(await run(context, signal, (caller) => invoke(params, caller.signal)));
		},
	};
}

/** Read-only entry: journal status and records. Reads never create directories. */
export function readTools(access: ReturnType<typeof createWorkspaceAccess>, run: Run): ToolDefinition[] {
	const list = (input: Record<string, unknown>) =>
		listRecords(access, {
			journal: input.journal as JournalName,
			query: input.query as string | undefined,
			root: HANDLE,
		});
	const specs: Spec[] = [
		{
			name: "discovery_status",
			label: "Discovery · status",
			description: "Read this workspace's discovery binding and journal counts.",
			parameters: emptySchema,
			annotations: readOnly,
			invoke: () => readOverview(access, HANDLE),
		},
		{
			name: "discovery_list_records",
			label: "Discovery · records",
			description:
				"List up to 32 records of one discovery journal; observations are not scientific validation.",
			parameters: recordsSchema,
			annotations: readOnly,
			invoke: list,
		},
		{
			name: "discovery_search_records",
			label: "Discovery · search",
			description: "Search one discovery journal by text (up to 32 records).",
			parameters: recordsSchema,
			annotations: readOnly,
			invoke: list,
		},
	];
	return specs.map((spec) => define(spec, run));
}

function workspaceSpecs(
	runtime: DiscoveryRuntime,
	ensureRoot: (signal: AbortSignal) => Promise<void>,
): Spec[] {
	return [
		{
			name: "discovery_bind_workspace",
			label: "Discovery · bind",
			description:
				"Bind this workspace's discovery journals (<project>/.pi/pi-discovery, or the pi-discovery.dir setting) and take the writer lease. Existing journals need acknowledgeExistingData: true.",
			parameters: bindingSchema,
			annotations: write,
			invoke: async (input, signal) => {
				await ensureRoot(signal);
				return runtime.bind({
					root: HANDLE,
					acknowledgeExistingData: input.acknowledgeExistingData === true,
				});
			},
		},
		{
			name: "discovery_create_plan",
			label: "Discovery · plan",
			description: "Save a ranked exploration plan. Does not execute code or certify scientific validity.",
			parameters: planSchema,
			annotations: write,
			invoke: (input) => runtime.createPlan(input as never),
		},
		{
			name: "discovery_record_inquiry",
			label: "Discovery · Inquiry",
			description:
				"Record a discovery question and attempt in this workspace's Inquiry ledger (needs pi-inquiry, bound). Records stay asserted data.",
			parameters: inquirySchema,
			annotations: write,
			invoke: (input) => runtime.recordInquiry(input as unknown as DiscoveryLedgerInput),
		},
	];
}

function kernelSpecs(runtime: DiscoveryRuntime): Spec[] {
	return [
		{
			name: "discovery_list_kernels",
			label: "Discovery · logical kernel",
			description: "List this workspace's logical kernels and execution intents with their ownership.",
			parameters: emptySchema,
			annotations: write,
			invoke: () => runtime.listKernels(),
		},
		{
			name: "discovery_create_kernel",
			label: "Discovery · logical kernel",
			description:
				"Create a creator-owned logical kernel and budget; no container starts. Execution still needs a cached exact image and approval.",
			parameters: kernelSchema,
			annotations: write,
			invoke: (input) => runtime.createKernel(input as never),
		},
		{
			name: "discovery_execute_kernel",
			label: "Discovery · logical kernel",
			description:
				"Run code in your own logical kernel after per-run approval (local container, or the harness compute tool).",
			parameters: kernelExecuteSchema,
			annotations: { ...write, openWorldHint: true },
			invoke: (input, signal) => runtime.executeKernel(input as { sessionId: string; code: string }, signal),
		},
		{
			name: "discovery_export_script",
			label: "Discovery · export script",
			description:
				"Export succeeded cells of your own logical kernel into a clean deterministic runs/<runDir>/pipeline.{py,R} and execution-history.json with SHA-256 digests (automatically omits failed/blocked cells).",
			parameters: kernelIdSchema,
			annotations: write,
			invoke: (input, signal) => runtime.exportScript(input as { sessionId: string }, signal),
		},
		{
			name: "discovery_close_kernel",
			label: "Discovery · logical kernel",
			description: "Close your own logical kernel after its owned cleanup.",
			parameters: kernelIdSchema,
			annotations: write,
			invoke: (input, signal) => runtime.closeKernel(input as { sessionId: string }, signal),
		},
		{
			name: "discovery_reconcile_executions",
			label: "Discovery · logical kernel",
			description: "Persist verified receipts and observed kernel closures of your own executions.",
			parameters: emptySchema,
			annotations: write,
			invoke: (_input, signal) => runtime.reconcile(signal),
		},
	];
}

function executionSpecs(ports: RuntimePorts): Spec[] {
	return [
		{
			name: "discovery_execution_environment",
			label: "Discovery · execution",
			description:
				"Show the configured cached Python/R image IDs (runs the container CLI; never pulls) and any harness compute tool.",
			parameters: emptySchema,
			annotations: write,
			invoke: () => ports.call("execution.describe", null),
		},
		{
			name: "discovery_execution_receipt",
			label: "Discovery · execution",
			description: "Read this session's own execution receipt; missing is not closed.",
			parameters: requestSchema,
			annotations: write,
			invoke: (input) => ports.call("execution.receipt", input),
		},
		{
			name: "discovery_cancel_execution",
			label: "Discovery · execution",
			description: "Cancel your accepted execution, wait for owned cleanup and return its terminal receipt.",
			parameters: requestSchema,
			annotations: { ...write, destructiveHint: true },
			invoke: (input) => ports.call("execution.cancel", input),
		},
	];
}

/** Full entry: binding, plans, Inquiry records, kernels and execution. */
export function writeTools(
	runtime: DiscoveryRuntime,
	ports: RuntimePorts,
	run: Run,
	ensureRoot: (signal: AbortSignal) => Promise<void>,
	creator: (context: ExtensionToolContext) => void,
): ToolDefinition[] {
	return [...workspaceSpecs(runtime, ensureRoot), ...kernelSpecs(runtime), ...executionSpecs(ports)].map(
		(spec) => define(spec, run, creator),
	);
}
