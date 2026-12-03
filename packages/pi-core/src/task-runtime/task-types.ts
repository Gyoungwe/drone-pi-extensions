/** Task plan and acceptance contracts owned by pi-core (formerly mirrored in the retired plugin-api). */

/** `customType` of the task card message (`pi.sendMessage`); README "Contract with Drone". */
export const TASK_STATUS_MESSAGE = "pi-core.task-status";

export type TaskAcceptanceDefinition = Readonly<Record<string, unknown>>;

export interface TaskAcceptanceVerifier {
	readonly kind: string;
	readonly fields: readonly string[];
	readonly evidenceKind: string;
	readonly operationVerifier: string;
	readonly label: ((acceptance: Record<string, unknown>) => unknown) | null;
	readonly verify: ((acceptance: Record<string, unknown>, context: unknown) => unknown) | null;
	readonly observe: ((event: unknown, details: unknown) => unknown) | null;
	readonly resolve: ((review: unknown, context: unknown) => unknown) | null;
	readonly identify: ((event: unknown, details: unknown) => unknown) | null;
	readonly consent: ((acceptance: Record<string, unknown>) => unknown) | null;
	readonly pending: ((milestone: unknown) => unknown) | null;
	readonly acknowledgeError: unknown;
}

/** Model plan data as `task_plan` receives it. */
export interface TaskMilestoneInput {
	readonly id: string;
	readonly title: string;
	readonly dependsOn?: readonly string[];
	readonly acceptance: Readonly<Record<string, unknown>> & { readonly kind: string };
}

export interface TaskPlanMilestone {
	readonly id: string;
	readonly title: string;
	readonly dependsOn: readonly string[];
	readonly acceptance: Readonly<Record<string, unknown>>;
	readonly state: "pending";
	readonly evidence: null;
}

/** Optional remote-compute scope a plan may carry; shown to the user before authorization. */
export interface ComputeAuthorization {
	agentCode?: boolean;
	hosts: string[];
	remoteRead: string[];
	remoteWrite: string[];
	budget: {
		maxCoreHours: number;
		maxWalltimeMinutes: number;
		maxConcurrentJobs: number;
		maxDiskGb: number;
	};
}

/** Where the task checkpoint lives: Pi's session file (`persistent`) or memory only. */
export interface TaskStorage {
	readonly mode: "persistent" | "memory";
	readonly state: "durable" | "deferred" | "needs-reopen";
}
