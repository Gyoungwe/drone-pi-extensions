import { createKernelOperations } from "./runtime-kernels.js";
import { owner } from "./runtime-owner.js";
import type { RuntimePorts } from "./runtime-ports.js";
import type { BoundWorkspaceRoot, WorkspaceOwner, WorkspaceScope } from "./runtime-state.js";
import { createWorkspaceAccess, createWorkspaceOperations } from "./runtime-workspace.js";

export interface DiscoveryRuntimeContext {
	readonly applicationId: string;
	readonly signal: AbortSignal;
	readonly capabilities: RuntimePorts;
}
export type DiscoveryRuntime = Awaited<ReturnType<typeof createDiscoveryRuntime>>;

/** Write-side domain owner of the full entry; each call resolves its canonical workspace through the ports. */
export async function createDiscoveryRuntime({
	applicationId,
	signal,
	capabilities,
}: DiscoveryRuntimeContext) {
	const owners = new Map<string, WorkspaceOwner>();
	const state = { applicationId, signal, capabilities, owners };
	const access = createWorkspaceAccess(capabilities);
	const context = {
		...state,
		...access,
		owner: (scope: WorkspaceScope, root: BoundWorkspaceRoot) => owner({ ...state, ...access }, scope, root),
	};
	return {
		...access,
		...createWorkspaceOperations(context),
		...createKernelOperations(context),
		owners,
		async dispose() {
			await Promise.all([...owners.values()].map((item) => item.service.dispose()));
			owners.clear();
		},
	};
}
