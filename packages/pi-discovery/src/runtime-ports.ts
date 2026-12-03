/**
 * Ports between the discovery runtime and its Node adapter (native-host.ts / native-writes.ts).
 * Execution shapes match @gyoungwe/node-runtime's container executor structurally.
 */
export type CallerScope =
	| { readonly kind: "application" }
	| { readonly kind: "workspace"; readonly workspaceId: string; readonly workspaceDirectory: string }
	| {
			readonly kind: "session";
			readonly workspaceId: string;
			readonly workspaceDirectory: string;
			readonly sessionId: string;
	  };
export interface RuntimePorts {
	call(name: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
}
export interface RootDescription {
	readonly handle: string;
	readonly kind: "state" | "files" | "binary-state";
	readonly path: string;
	readonly access: "read" | "read-write";
}
export type StateReadResult =
	| { readonly kind: "missing"; readonly version: null }
	| { readonly kind: "value"; readonly value: unknown; readonly version: string };
export interface StateWriteInput {
	readonly root: string;
	readonly path: string;
	readonly value: unknown;
	readonly expectedVersion: string | null;
}
type Language = "python" | "r";
type Classification = "public" | "internal" | "controlled" | "restricted";
export interface ExecutionInput {
	readonly requestId: string;
	readonly language: Language;
	readonly code: string;
	readonly runDirectory: string;
	/** Exact image identity; mutable tags are not execution authority. */
	readonly image: string;
	readonly timeoutMs: number;
	readonly maxOutputBytes: number;
	readonly dataClassification: Classification;
}
export interface ExecutionDescription {
	readonly kind: "container" | "unavailable";
	readonly images: Readonly<Partial<Record<Language, string>>>;
	readonly networkDisabled: true;
	readonly writesOnlyToRunDirectory: true;
	/** Set when runs go to the harness compute tool instead of the local container engine. */
	readonly remote?: string;
}
export interface ExecutionReceipt {
	readonly id: string;
	readonly requestId: string;
	readonly language: Language;
	readonly codeSha256: string;
	readonly runDirectory: string;
	readonly image: string;
	readonly status: "accepted" | "succeeded" | "failed" | "cancelled" | "cleanup-failed";
	readonly acceptedAt: string;
	readonly finishedAt?: string;
	readonly exitCode?: number;
	readonly durationMs?: number;
	readonly producedBytes?: number;
}
export type ExecutionReceiptResult =
	| { readonly kind: "missing" }
	| { readonly kind: "value"; readonly receipt: ExecutionReceipt };
export interface ExecutionResult {
	readonly receipt: ExecutionReceipt;
	readonly result: {
		readonly exitCode: number;
		readonly durationMs: number;
		readonly producedBytes: number;
		readonly outputs: readonly {
			readonly text: string;
			readonly contentKind: "summary" | "plot" | "table" | "raw";
			readonly classification: Classification;
		}[];
	};
}
